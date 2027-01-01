import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { harnessOwner, type Owner } from "@astrosheep/square";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { VerbName } from "../library/keiyaku-verbs.js";
import { describeModelTools } from "../library/model-tools.js";
import type { ExecutionObservation, ExecutionObserver } from "../protocol/execution-observation.js";
import { callModelTool } from "./call.js";
import { serverDescription, serverInstructions } from "./description.js";

type McpAdapterInput = Readonly<{
  cwd: string;
  environment: Readonly<Record<string, string | undefined>>;
  version: string;
}>;

const antigravityConversation = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

function antigravityOwner(conversation: unknown, required: boolean): Owner | undefined {
  if (conversation === undefined && !required) return undefined;
  if (typeof conversation !== "string" || !antigravityConversation.test(conversation)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      "Expected an Antigravity conversation UUID in antigravity.google/conversation_id",
    );
  }
  return harnessOwner({ channel: "antigravity", session: conversation });
}

async function antigravityDirectory(server: Server, cwd: unknown, signal: AbortSignal): Promise<string> {
  if (typeof cwd === "string" && isAbsolute(cwd)) return cwd;
  // agy launches bundled servers inside the installed plugin, outside the workspace.
  const { roots } = server.getClientCapabilities()?.roots ? await server.listRoots({}, { signal }) : { roots: [] };
  const uris = new Set(roots.map((root) => root.uri));
  if (uris.size === 1) {
    try {
      return fileURLToPath(roots[0]!.uri);
    } catch {
      // Non-local roots cannot supply a filesystem coordinate.
    }
  }
  throw new McpError(ErrorCode.InvalidParams, "Antigravity needs one local workspace root or an absolute cwd");
}

function createMcpServer(version: string): Server {
  return new Server(
    { name: "keiyaku", version, description: serverDescription(version) },
    { capabilities: { tools: {} }, instructions: serverInstructions() },
  );
}

function progressMessage(event: ExecutionObservation): string {
  switch (event.kind) {
    case "admitted":
      return `${event.fact.kind} admitted`;
    case "stage":
      return `${event.stage} ${event.state}`;
    case "verification": {
      const { index, total, phase, name } = event.observation;
      const state = event.observation.kind === "phase" ? event.observation.state : event.observation.stream;
      return `check ${index}/${total}: ${phase}${name === undefined ? "" : ` (${name})`} ${state}`;
    }
  }
}

export function createKeiyakuMcpServer(input: McpAdapterInput): Readonly<{ server: Server; close(): Promise<void> }> {
  const cwd = input.cwd;
  const environment = { ...input.environment };
  const antigravity = environment.KEIYAKU_ANTIGRAVITY_MCP_CONTEXT === "1";
  const home = environment.KEIYAKU_HOME?.trim() || undefined;
  const server = createMcpServer(input.version);
  const catalogue = describeModelTools();
  const tools: Tool[] = catalogue.map(({ verb: _verb, ...tool }) => tool as Tool);
  const pending = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
    const entry = catalogue.find((tool) => tool.name === request.params.name);
    if (entry === undefined) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    const owner = antigravityOwner(request.params._meta?.["antigravity.google/conversation_id"], antigravity);
    const token = extra._meta?.progressToken;
    let progress = 0;
    // The native observer boundary contains synchronous and asynchronous transport failures.
    const observe: ExecutionObserver | undefined =
      token !== undefined && (entry.verb === "verify" || entry.verb === "deliver" || entry.verb === "review")
        ? (event) =>
            extra.sendNotification({
              method: "notifications/progress",
              params: { progressToken: token, progress: ++progress, message: progressMessage(event) },
            })
        : undefined;
    const operation = call(entry.verb, request.params.arguments, extra.signal, owner, observe);
    pending.add(operation);
    void operation.finally(() => pending.delete(operation)).catch(() => {});
    return operation;
  });

  async function call(
    name: VerbName,
    args: Record<string, unknown> | undefined,
    signal: AbortSignal,
    owner: Owner | undefined,
    observe: ExecutionObserver | undefined,
  ): Promise<CallToolResult> {
    const directory = antigravity ? await antigravityDirectory(server, args?.cwd, signal) : cwd;
    try {
      const {
        disposition,
        value: _value,
        owner: _owner,
        ...result
      } = await callModelTool(
        name,
        args,
        {
          cwd: directory,
          environment,
          ...(home === undefined ? {} : { home }),
          ...(owner === undefined ? {} : { identity: { owner } }),
        },
        signal,
        observe,
      );
      return { ...result, _meta: { "keiyaku/disposition": disposition } };
    } catch (error) {
      console.error("keiyaku-mcp: failed to project result", error);
      throw error;
    }
  }
  return {
    server,
    close: () =>
      (closing ??= (async () => {
        await server.close();
        await Promise.allSettled([...pending]);
      })()),
  };
}
