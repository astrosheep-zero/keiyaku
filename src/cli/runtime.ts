import { isKeiyakuError } from "../errors.js";
import { resolve } from "node:path";
import { Keiyaku } from "../index.js";
import { debtBodyEditsSchema } from "../debt/input.js";
import type { DebtBodyEdit } from "../debt/index.js";
import { failureReceipt, KeiyakuError, type FailureReceipt } from "../library/outcome.js";
import type { VerbInput, VerbName } from "../library/keiyaku-verbs.js";
import type { ExecutionObserver } from "../protocol/execution-observation.js";
import { acquireAkumaRequest, runAkumaHistory } from "./commands/akuma.js";
import { acquireContractRequest, runContractRequest } from "./commands/contract.js";
import { installOutcome, installHarnesses, renderInstallText } from "./commands/install.js";
import { resolveInvocationCoordinates } from "./coordinates.js";
import { BindDraftError } from "./draft.js";
import {
  assertExplicitRepoUse,
  CliUsageError,
  usageGuideForCommand,
  type ParsedCommand,
  type ParsedInvocation,
  type VerbRequest,
  type DebtPendingRequest,
} from "./parse.js";
import { createExecutionProgressRenderer } from "./render/execution-progress.js";
import { renderVerb } from "./render/verbs.js";
import { renderRefusal } from "./render/refusal.js";
import { safeText, type RecoveryCoordinates } from "./render/terminal.js";
import { cliExitCode, displayContext, emit, writeJson, writeStderr, writeStdout, type CliOutcome } from "./streams.js";
import { isBlankInput, renderUsageMessage, usageAcceptanceLines } from "./usage.js";

export type ParsedCommandInvocation = Extract<ParsedInvocation, { command: ParsedCommand }>;

type ExecutionProgressDriver = Readonly<{ observe: ExecutionObserver; finish: () => Promise<void> }>;

/** Everything one invocation's leaves need at the process edge; Product JSON never sees this. */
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

function memoized(reader: () => Promise<string>): () => Promise<string> {
  let value: Promise<string> | undefined;
  return () => (value ??= reader());
}

/** Builds the one live progress observer for an invocation; the leaf owns when it finishes. */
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

// Acquisition may fail before the parsed input has all its required fields.
function renderThrownCompletion(
  error: unknown,
  command: ParsedCommand,
  recoveryCoordinates: RecoveryCoordinates,
  failure: FailureReceipt,
): string {
  if (!("name" in command)) return `\u00d7 install failed\n  reason  ${safeText(failure.diagnostic)}`;
  return renderVerb(command.name, command.input as VerbInput<VerbName>, { kind: "threw", error }, {
    ...displayContext(), disposition: failure.disposition, recoveryCoordinates, failure,
  });
}

function writeBindDraftFailure(error: BindDraftError, command: ParsedCommand, signal: AbortSignal): CliOutcome {
  const refusal = {
    kind: "invalid-document" as const,
    diagnostic: error.original instanceof Error ? error.original.message : String(error.original),
  };
  const receipt = failureReceipt(error.original, "bind", signal);
  if (command.output === "json") writeJson({ ...receipt, draft: error.draft });
  else writeStdout(renderRefusal({ operation: "bind", refusal }, error.draft));
  return receipt.disposition;
}

function writeFailure(error: unknown, command: ParsedCommand, recoveryCoordinates: RecoveryCoordinates, signal: AbortSignal): CliOutcome {
  if (error instanceof BindDraftError) return writeBindDraftFailure(error, command, signal);
  const failure = failureReceipt(error, "name" in command ? command.name : command.command, signal);
  const text = () => renderThrownCompletion(error, command, recoveryCoordinates, failure);
  if (command.output === "json") writeJson(failure);
  else if (
    isKeiyakuError(error, "akuma-not-born") ||
    isKeiyakuError(error, "akuma-address") ||
    isKeiyakuError(error, "akuma-observation")
  ) {
    const guide = isKeiyakuError(error, "akuma-observation") ? [] : usageAcceptanceLines(usageGuideForCommand(command));
    writeStderr([text(), ...guide].join("\n"));
  } else if (isKeiyakuError(error, "akuma-name") && "name" in command && command.name === "spawn") {
    writeStdout([text(), ...usageAcceptanceLines(usageGuideForCommand(command))].join("\n"));
  } else if (error instanceof KeiyakuError && error.outcome !== undefined) writeStdout(text());
  else if (failure.disposition === "usage")
    writeStderr(
      renderUsageMessage(
        error instanceof Error ? error.message : String(error),
        error instanceof CliUsageError ? (error.guide ?? usageGuideForCommand(command)) : usageGuideForCommand(command),
      ),
    );
  else writeStderr(text());
  return failure.disposition;
}

function parseDebtEditsJson(bytes: string): readonly DebtBodyEdit[] {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes);
  } catch (cause) {
    throw new CliUsageError(
      `debt update stdin must be a JSON array of {"old":"...","new":"..."} edits: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const parsed = debtBodyEditsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliUsageError('debt update stdin must be a nonempty JSON array of {"old":"...","new":"..."} edits');
  }
  return parsed.data;
}

async function acquireDebtRequest(request: DebtPendingRequest, runtime: CliRuntime): Promise<VerbRequest> {
  const bytes = await runtime.readStdin();
  if (request.name === "debt.addDocument") {
    if (isBlankInput(bytes)) throw new CliUsageError("debt add requires a nonblank stdin document");
    return { name: request.name, input: { markdown: bytes }, output: request.output };
  }
  if (request.name === "debt.add") {
    return { name: request.name, input: { ...request.input, body: bytes }, output: request.output };
  }
  if ("edits" in request.acquire) {
    if (isBlankInput(bytes)) throw new CliUsageError("debt update requires a nonblank JSON edits array on stdin");
    return {
      name: request.name,
      input: { ...request.input, edits: parseDebtEditsJson(bytes) },
      output: request.output,
    };
  }
  return { name: request.name, input: { ...request.input, body: bytes }, output: request.output };
}

export async function runCliCommand(invocation: ParsedCommandInvocation, input: CliRuntimeInput = {}): Promise<number> {
  const result = await runCommand(invocation, input);
  return typeof result === "number" ? result : cliExitCode(result);
}

function invocationCoordinates(
  invocation: ParsedCommandInvocation,
  input: CliRuntimeInput,
  environment: NodeJS.ProcessEnv,
) {
  return resolveInvocationCoordinates(
    {
      processCwd: input.cwd ?? process.cwd(),
      ...(invocation.cwd === undefined ? {} : { cwd: invocation.cwd }),
      ...(invocation.repo === undefined ? {} : { repo: invocation.repo }),
      command: invocation.command,
    },
    environment,
  );
}

async function acquireCommandRequest(
  command: Extract<ParsedCommand, { name: string }>,
  runtime: CliRuntime,
): Promise<VerbRequest> {
  if (!("acquire" in command)) return command;
  if (command.name === "debt.add" || command.name === "debt.addDocument" || command.name === "debt.update")
    return await acquireDebtRequest(command, runtime);
  if (command.name === "spawn" || command.name === "tell" || command.name === "report" || command.name === "fork")
    return await acquireAkumaRequest(command, runtime);
  return await acquireContractRequest(command, runtime);
}

async function runCommand(invocation: ParsedCommandInvocation, input: CliRuntimeInput): Promise<CliOutcome | number> {
  const command = invocation.command;
  const environment = { ...(input.environment ?? process.env) };
  const home = environment.KEIYAKU_HOME?.trim() || undefined;
  const cancellation = cliCancellation(input.signal);
  let progress: Promise<ExecutionProgressDriver> | undefined;
  const recoveryCoordinates = {
    cwd: resolve(input.cwd ?? process.cwd(), invocation.cwd ?? "."),
    ...(invocation.repo === undefined ? {} : { repo: invocation.repo }),
  };
  try {
    assertExplicitRepoUse(command, invocation.repo);
    const runtime: CliRuntime = {
      environment,
      facet: Keiyaku.for({ ...recoveryCoordinates, environment, ...(home === undefined ? {} : { home }) }),
      recoveryCoordinates,
      readStdin: memoized(input.readStdin ?? processStdin),
      draftWorld: async () => (await invocationCoordinates(invocation, input, environment)).establishWorld(),
      signal: cancellation.signal,
      progress: () => (progress ??= writeExecutionProgress()),
    };
    if (!("name" in command)) {
      const result = await installHarnesses(command.harnesses, environment);
      return emit(command.output, result, () => renderInstallText(result), installOutcome(result));
    }
    const request = await acquireCommandRequest(command, runtime);
    if (
      request.name === "history" &&
      request.input.selector !== undefined &&
      !request.input.selector.startsWith("kei/")
    )
      return await runAkumaHistory(request, runtime);
    return await runContractRequest(request, runtime);
  } catch (error) {
    return writeFailure(error, command, recoveryCoordinates, cancellation.signal);
  } finally {
    cancellation.close();
  }
}
