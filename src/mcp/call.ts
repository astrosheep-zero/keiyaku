import { resolve } from "node:path";
import { formatZodError } from "../errors.js";
import { deliveryOwner } from "../library/keiyaku-attribution.js";
import { usageError } from "../library/keiyaku-coordinates.js";
import { Keiyaku, type KeiyakuFor } from "../library/keiyaku.js";
import {
  classifyVerb,
  type VerbCompletion,
  type VerbInput,
  type VerbName,
  type VerbOutput,
} from "../library/keiyaku-verbs.js";
import { modelCoordinates, modelToolOutput } from "../library/model-tools.js";
import { failureReceipt } from "../library/outcome.js";
import { renderVerb } from "../cli/render/verbs.js";
import { DEFAULT_CLI_COLUMNS, type RecoveryCoordinates } from "../cli/render/terminal.js";

/** Execute one model-facing tool call and project its answer exactly once for MCP and Pi. */
export async function callModelTool(
  name: VerbName,
  args: Readonly<Record<string, unknown>> | undefined,
  invocation: KeiyakuFor,
  signal?: AbortSignal,
) {
  const { cwd, repo, ...business } = args ?? {};
  const input = business as VerbInput<VerbName>;
  let completion: VerbCompletion<VerbOutput<VerbName>>;
  let recoveryCoordinates: RecoveryCoordinates | undefined;
  try {
    const parsed = modelCoordinates(name).safeParse({
      ...(cwd === undefined ? {} : { cwd }),
      ...(repo === undefined ? {} : { repo }),
    });
    if (!parsed.success) throw usageError(formatZodError(parsed.error));
    const coordinates = { ...parsed.data, cwd: resolve(invocation.cwd, parsed.data.cwd ?? ".") };
    recoveryCoordinates = coordinates;
    const value = await Keiyaku.for({ ...invocation, ...coordinates }).run(
      name,
      input,
      signal === undefined ? {} : { signal },
    );
    completion = { kind: "returned", value };
  } catch (error) {
    completion = { kind: "threw", error };
  }
  const disposition = classifyVerb(name, completion);
  const failure = completion.kind === "threw" ? failureReceipt(completion.error, name) : undefined;
  const actor = invocation.environment.KEIYAKU_ACTOR_ID;
  const owner =
    name === "ls" || name === "kanshi" || name === "status"
      ? deliveryOwner(invocation.environment, invocation.identity?.owner)
      : undefined;
  const text = renderVerb(name, input, completion, {
    surface: "mcp",
    disposition,
    ...(failure === undefined ? {} : { failure }),
    ...(recoveryCoordinates === undefined ? {} : { recoveryCoordinates }),
    columns: DEFAULT_CLI_COLUMNS,
    color: false,
    ...(owner === undefined ? {} : { owner }),
    ...(actor === undefined ? {} : { actor }),
  });
  const output = modelToolOutput(name, completion, disposition, failure?.spawn, owner);
  return {
    content: [{ type: "text" as const, text: output.isError ? `${disposition}\n${text}` : text }],
    ...output,
    disposition,
  };
}
