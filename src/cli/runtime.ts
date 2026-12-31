import { resolve } from "node:path";
import { isKeiyakuError } from "../errors.js";
import { Keiyaku } from "../index.js";
import { debtBodyEditsSchema } from "../debt/input.js";
import { amendEditsSchema } from "../library/input.js";
import { classifyVerb, type VerbInput, type VerbName } from "../library/keiyaku-verbs.js";
import { failureReceipt, KeiyakuError } from "../library/outcome.js";
import type { ExecutionObserver } from "../protocol/execution-observation.js";
import { installOutcome, installHarnesses, renderInstallText } from "./commands/install.js";
import { resolveInvocationCoordinates, resolveInvocationCwd } from "./coordinates.js";
import { BindDraftError, preserveBindDraft } from "./draft.js";
import {
  assertExplicitRepoUse,
  usageGuideForCommand,
  type ParsedCommand,
  type ParsedInvocation,
  type CliRequest,
  type VerbRequest,
} from "./parse.js";
import { createExecutionProgressRenderer } from "./render/execution-progress.js";
import { invocationAudience, renderVerb } from "./render/verbs.js";
import { renderBindDraftReceipt, renderRefusal } from "./render/refusal.js";
import { safeText, type RecoveryCoordinates } from "./render/terminal.js";
import { cliExitCode, displayContext, emit, writeJson, writeStderr, writeStdout, type CliOutcome } from "./streams.js";
import { CliUsageError, isBlankInput, renderUsageMessage, usageAcceptanceLines } from "./usage.js";

export type ParsedCommandInvocation = Extract<ParsedInvocation, { command: ParsedCommand }>;
type ExecutionProgressDriver = Readonly<{ observe: ExecutionObserver; finish: () => Promise<void> }>;

export type CliRuntime = Readonly<{
  environment: NodeJS.ProcessEnv;
  facet: Keiyaku;
  recoveryCoordinates: RecoveryCoordinates;
  readStdin: () => Promise<string>;
  draftWorld: () => Promise<string>;
  signal: AbortSignal;
  progress: () => Promise<ExecutionProgressDriver>;
}>;

export type CliRuntimeInput = Readonly<{
  cwd?: string;
  environment?: NodeJS.ProcessEnv;
  readStdin?: () => Promise<string>;
  signal?: AbortSignal;
}>;

async function processStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export async function writeExecutionProgress(
  stream: NodeJS.WritableStream = process.stderr,
): Promise<ExecutionProgressDriver> {
  const renderer = createExecutionProgressRenderer({ stream });
  return { observe: (event) => renderer.observe(event), finish: () => renderer.finish() };
}

function cliCancellation(signal: AbortSignal | undefined): Readonly<{ signal: AbortSignal; close(): void }> {
  if (signal !== undefined) return { signal, close: () => undefined };
  const controller = new AbortController();
  const cancel = (): void => controller.abort(new Error("CLI cancellation requested"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  return {
    signal: controller.signal,
    close(): void {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
    },
  };
}

function writeFailure(
  error: unknown,
  command: ParsedCommand,
  recoveryCoordinates: RecoveryCoordinates,
  signal: AbortSignal,
): CliOutcome {
  if (error instanceof BindDraftError) {
    const receipt = failureReceipt(error.original, "bind", signal);
    return emit(
      command.output,
      { ...receipt, draft: error.draft },
      () =>
        renderRefusal(
          {
            operation: "bind",
            refusal: { kind: "invalid-document", diagnostic: error.message },
          },
          error.draft,
        ),
      receipt.disposition,
    );
  }
  const failure = failureReceipt(error, "name" in command ? command.name : command.command, signal);
  // Acquisition can fail before all required input is present.
  const text = () =>
    "name" in command
      ? renderVerb(
          command.name,
          command.input as VerbInput<VerbName>,
          { kind: "threw", error },
          {
            ...displayContext(),
            disposition: failure.disposition,
            recoveryCoordinates,
            failure,
          },
        )
      : `\u00d7 install failed\n  reason  ${safeText(failure.diagnostic)}`;
  if (command.output === "json") writeJson(failure);
  else if (isKeiyakuError(error, "akuma-observation")) writeStderr(text());
  else if (isKeiyakuError(error, "akuma-not-born") || isKeiyakuError(error, "akuma-address"))
    writeStderr([text(), ...usageAcceptanceLines(usageGuideForCommand(command))].join("\n"));
  else if (isKeiyakuError(error, "akuma-name") && "name" in command && command.name === "spawn")
    writeStdout([text(), ...usageAcceptanceLines(usageGuideForCommand(command))].join("\n"));
  else if (error instanceof KeiyakuError && error.outcome !== undefined) writeStdout(text());
  else if (failure.disposition === "usage")
    writeStderr(
      renderUsageMessage(
        failure.diagnostic,
        (error instanceof CliUsageError ? error.guide : undefined) ?? usageGuideForCommand(command),
      ),
    );
  else writeStderr(text());
  return failure.disposition;
}

function parseEditsJson(bytes: string, subject: "amend" | "debt update") {
  if (isBlankInput(bytes)) throw new CliUsageError(`${subject} requires a nonblank JSON edits array on stdin`);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes);
  } catch (cause) {
    throw new CliUsageError(
      `${subject} stdin must be a JSON array of {"old":"...","new":"..."} edits: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const schema = subject === "amend" ? amendEditsSchema : debtBodyEditsSchema;
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new CliUsageError(`${subject} stdin must be a nonempty JSON array of {"old":"...","new":"..."} edits`);
  return parsed.data;
}

async function acquireRequest(request: CliRequest, readStdin: CliRuntime["readStdin"]): Promise<VerbRequest> {
  if (!("acquire" in request)) return request;
  const { name, output } = request;
  if (name === "spawn" || name === "fork" || name === "tell" || name === "report") {
    const source = request.acquire.prompt;
    const prompt = source?.kind === "stdin" ? await readStdin() : source?.value;
    if (source?.kind === "stdin" && isBlankInput(prompt!))
      throw new CliUsageError(`${name} requires a nonblank prompt`);
    const optional = prompt === undefined ? {} : { prompt };
    switch (name) {
      case "spawn":
        return { name, output, input: { ...request.input, ...optional } };
      case "fork":
        return { name, output, input: { ...request.input, ...optional } };
      case "tell":
        return { name, output, input: { ...request.input, prompt: prompt! } };
      case "report":
        return { name, output, input: { text: prompt! } };
    }
  }
  const bytes = await readStdin();
  switch (name) {
    case "review":
      return { name, output, input: { ...request.input, summary: bytes } };
    case "amend":
      return { name, output, input: { ...request.input, edits: parseEditsJson(bytes, "amend") } };
    case "bind":
      if (isBlankInput(bytes)) throw new CliUsageError("bind requires a nonblank stdin document");
      return { name, output, input: { ...request.input, terms: bytes } };
    case "debt.addDocument":
      if (isBlankInput(bytes)) throw new CliUsageError("debt add requires a nonblank stdin document");
      return { name, output, input: { markdown: bytes } };
    case "debt.add":
      return { name, output, input: { ...request.input, body: bytes } };
    case "debt.update":
      return {
        name,
        output,
        input:
          "edits" in request.acquire
            ? { ...request.input, edits: parseEditsJson(bytes, "debt update") }
            : { ...request.input, body: bytes },
      };
  }
}

async function bindDraftReceipt(world: () => Promise<string>, markdown: string) {
  try {
    return await preserveBindDraft(await world(), markdown);
  } catch (error) {
    return { warning: `bind draft could not be preserved: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function runCliRequest(command: CliRequest, runtime: CliRuntime): Promise<CliOutcome> {
  const request = await acquireRequest(command, runtime.readStdin);
  const { name, input, output } = request;
  if (name === "review" && isBlankInput(request.input.summary))
    throw new CliUsageError("review requires a nonblank summary");
  const markdown = name === "bind" && request.input.forkOf === undefined ? request.input.terms : undefined;
  const progressing = name === "deliver" || name === "verify" || name === "review";
  const driver = progressing && output === "text" ? await runtime.progress() : undefined;
  const value = await runtime.facet
    .run(name, input, {
      signal: runtime.signal,
      ...(driver === undefined ? {} : { observe: driver.observe }),
    })
    .catch(async (error: unknown) => {
      if (markdown !== undefined && isKeiyakuError(error, "contract-document"))
        throw new BindDraftError(
          error,
          await bindDraftReceipt(() => resolveInvocationCwd(runtime.recoveryCoordinates), markdown),
        );
      throw error;
    })
    .finally(async () => {
      await driver?.finish().catch(() => undefined);
    });
  const completion = { kind: "returned" as const, value };
  const disposition = classifyVerb(name, completion);
  const kind = "kind" in value ? value.kind : undefined;
  const draft =
    markdown !== undefined && kind === "refused" ? await bindDraftReceipt(runtime.draftWorld, markdown) : undefined;
  const exact =
    name === "history" &&
    (kind === "akuma-activity" || kind === "akuma-report" || kind === "akuma-exact" || kind === "akuma-answer");
  return emit(
    output,
    value,
    () => {
      const text = renderVerb(name, input, completion, {
        ...displayContext(),
        ...invocationAudience(name, runtime),
        disposition,
        recoveryCoordinates: runtime.recoveryCoordinates,
      });
      return draft === undefined ? text : `${text}\n${renderBindDraftReceipt(draft)}`;
    },
    disposition,
    exact,
  );
}

export async function runCliCommand(invocation: ParsedCommandInvocation, input: CliRuntimeInput = {}): Promise<number> {
  const { command, cwd, repo } = invocation;
  const environment = { ...(input.environment ?? process.env) };
  const home = environment.KEIYAKU_HOME?.trim() || undefined;
  const cancellation = cliCancellation(input.signal);
  const processCwd = input.cwd ?? process.cwd();
  const recoveryCoordinates = { cwd: resolve(processCwd, cwd ?? "."), ...(repo === undefined ? {} : { repo }) };
  try {
    assertExplicitRepoUse(command, repo);
    if (!("name" in command)) {
      const result = await installHarnesses(command.harnesses, environment);
      return cliExitCode(emit(command.output, result, () => renderInstallText(result), installOutcome(result)));
    }
    return cliExitCode(
      await runCliRequest(command, {
        environment,
        facet: Keiyaku.for({ ...recoveryCoordinates, environment, ...(home === undefined ? {} : { home }) }),
        recoveryCoordinates,
        readStdin: input.readStdin ?? processStdin,
        draftWorld: async () =>
          (await resolveInvocationCoordinates({ processCwd, ...invocation }, environment)).establishWorld(),
        signal: cancellation.signal,
        progress: writeExecutionProgress,
      }),
    );
  } catch (error) {
    return cliExitCode(writeFailure(error, command, recoveryCoordinates, cancellation.signal));
  } finally {
    cancellation.close();
  }
}
