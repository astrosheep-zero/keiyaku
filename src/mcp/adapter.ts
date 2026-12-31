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
    const operation = call(entry.verb, request.params.arguments, extra.signal, owner);
    pending.add(operation);
    void operation.finally(() => pending.delete(operation)).catch(() => {});
    return operation;
  });

  async function call(
    name: VerbName,
    args: Record<string, unknown> | undefined,
    signal: AbortSignal,
    owner: Owner | undefined,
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
