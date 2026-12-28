export { renderAkumaHelp } from "./akuma-grammar.js";
import type { AkumaPromptSource } from "./akuma-grammar.js";
import type { PendingRequest, VerbRequest } from "../parse.js";
import { CliUsageError, isBlankInput } from "../usage.js";
import { classifyVerb } from "../../library/keiyaku-verbs.js";
import { type CliOutcome, displayContext, writeJson, writeStdout } from "../streams.js";
import type { CliRuntime } from "../runtime.js";
import { renderVerb } from "../render/verbs.js";

async function promptBody(
  action: "spawn" | "tell" | "report" | "fork",
  prompt: AkumaPromptSource,
  runtime: CliRuntime,
): Promise<string> {
  if (prompt.kind !== "stdin") return prompt.value;
  const bytes = await runtime.readStdin();
  if (isBlankInput(bytes)) throw new CliUsageError(`${action} requires a nonblank prompt`);
  return bytes;
}

export async function acquireAkumaRequest(
  request: Extract<PendingRequest, { name: "spawn" | "tell" | "report" | "fork" }>,
  runtime: CliRuntime,
): Promise<VerbRequest<"spawn" | "tell" | "report" | "fork">> {
  const prompt =
    request.acquire.prompt === undefined ? undefined : await promptBody(request.name, request.acquire.prompt, runtime);
  if (request.name === "report") return { name: "report", input: { text: prompt! }, output: request.output };
  if (request.name === "tell")
    return { name: "tell", input: { ...request.input, prompt: prompt! }, output: request.output };
  if (request.name === "fork")
    return {
      name: "fork",
      input: { ...request.input, ...(prompt === undefined ? {} : { prompt }) },
      output: request.output,
    };
  const parsed = {
    ...request.input,
    ...(prompt === undefined ? {} : { prompt }),
  };
  return { name: "spawn", input: parsed, output: request.output };
}

function emitAnswer(body: string, exact: boolean): void {
  if (exact) process.stdout.write(body);
  else writeStdout(body);
}

export async function runAkumaHistory(request: VerbRequest<"history">, runtime: CliRuntime): Promise<CliOutcome> {
  const { input, output } = request;
  const result = await runtime.facet.run("history", input, { signal: runtime.signal });
  if (
    result.kind === "contract" ||
    result.kind === "contract-exact" ||
    result.kind === "contract-unknown-history" ||
    result.kind === "contract-missing"
  )
    throw new Error("Akuma history returned a non-Akuma result");
  const completion = { kind: "returned" as const, value: result };
  if (output === "json") writeJson(result);
  else {
    const raw =
      result.kind === "akuma-activity" ||
      result.kind === "akuma-report" ||
      result.kind === "akuma-exact" ||
      result.kind === "akuma-answer";
    emitAnswer(renderVerb("history", input, completion, displayContext()), raw);
  }
  return classifyVerb("history", completion);
}
