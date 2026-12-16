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
import { serverDescription } from "./description.js";

type McpAdapterInput = Readonly<{
  cwd: string;
  environment: Readonly<Record<string, string | undefined>>;
  version: string;
}>;

function createMcpServer(version: string): Server {
  const description = serverDescription(version);
  return new Server(
    { name: "keiyaku", version, description },
    { capabilities: { tools: {} }, instructions: description },
  );
}

export function createKeiyakuMcpServer(input: McpAdapterInput): Readonly<{ server: Server; close(): Promise<void> }> {
  const cwd = input.cwd;
  const environment = { ...input.environment };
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
    const operation = call(entry.verb, request.params.arguments, extra.signal);
    pending.add(operation);
    void operation.finally(() => pending.delete(operation)).catch(() => {});
    return operation;
  });

  async function call(
    name: VerbName,
    args: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    try {
      const { disposition, ...result } = await callModelTool(
        name,
        args,
        { cwd, environment, ...(home === undefined ? {} : { home }) },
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
