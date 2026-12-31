import { isKeiyakuError } from "../../errors.js";
import { deliveryOwner } from "../../library/keiyaku-attribution.js";
import { amendEditsSchema } from "../../library/input.js";
import type { AmendEdit } from "../../library/contract-types.js";
import { classifyVerb } from "../../library/keiyaku-verbs.js";
import { renderVerb } from "../render/verbs.js";
import { resolveInvocationCwd } from "../coordinates.js";
import { BindDraftError, preserveBindDraft } from "../draft.js";
import { renderBindDraftReceipt } from "../render/refusal.js";
import { failureReceipt } from "../../library/outcome.js";
import type { CliRuntime } from "../runtime.js";
import type { PendingRequest, VerbRequest } from "../parse.js";
import { type CliOutcome, displayContext, emit } from "../streams.js";
import { CliUsageError, isBlankInput } from "../usage.js";

function draftWarning(error: unknown): Readonly<{ warning: string }> {
  return { warning: `bind draft could not be preserved: ${error instanceof Error ? error.message : String(error)}` };
}

async function bindDraftReceipt(world: () => Promise<string>, markdown: string) {
  try {
    return await preserveBindDraft(await world(), markdown);
  } catch (error) {
    return draftWarning(error);
  }
}

function parseAmendEditsJson(bytes: string): readonly AmendEdit[] {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes);
  } catch (cause) {
    throw new CliUsageError(
      `amend stdin must be a JSON array of {"old":"...","new":"..."} edits: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const parsed = amendEditsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliUsageError('amend stdin must be a nonempty JSON array of {"old":"...","new":"..."} edits');
  }
  return parsed.data;
}

export async function acquireContractRequest(
  request: Exclude<PendingRequest, { name: "spawn" | "tell" | "report" | "fork" }>,
  runtime: CliRuntime,
): Promise<VerbRequest> {
  const bytes = await runtime.readStdin();
  if (request.name === "review") {
    if (isBlankInput(bytes)) throw new CliUsageError("review requires a nonblank summary");
    return { name: request.name, input: { ...request.input, summary: bytes }, output: request.output };
  }
  if (request.name === "amend") {
    if (isBlankInput(bytes)) throw new CliUsageError("amend requires a nonblank JSON edits array on stdin");
    return {
      name: request.name,
      input: { ...request.input, edits: parseAmendEditsJson(bytes) },
      output: request.output,
    };
  }
  if (request.name === "bind") {
    if (isBlankInput(bytes)) throw new CliUsageError("bind requires a nonblank stdin document");
    return { name: request.name, input: { ...request.input, terms: bytes }, output: request.output };
  }
  return { name: request.name, input: { ...request.input, body: bytes }, output: request.output };
}

async function invokeAndFinish(request: VerbRequest, runtime: CliRuntime): Promise<CliOutcome> {
  const progressing = request.name === "deliver" || request.name === "verify" || request.name === "review";
  const driver = progressing && request.output === "text" ? await runtime.progress() : undefined;
  const value = await runtime.facet
    .run(request.name, request.input, {
      signal: runtime.signal,
      ...(driver === undefined ? {} : { observe: driver.observe }),
    })
    .finally(async () => {
      if (driver !== undefined) await driver.finish().catch(() => undefined);
    });
  const completion = { kind: "returned" as const, value };
  const disposition = classifyVerb(request.name, completion);
  const owner =
    request.name === "ls" || request.name === "kanshi" || request.name === "status"
      ? deliveryOwner(runtime.environment)
      : undefined;
  return emit(
    request.output,
    value,
    () =>
      renderVerb(request.name, request.input, completion, {
        ...displayContext(),
        disposition,
        recoveryCoordinates: runtime.recoveryCoordinates,
        ...(owner === undefined ? {} : { owner }),
        ...(runtime.environment.KEIYAKU_ACTOR_ID === undefined ? {} : { actor: runtime.environment.KEIYAKU_ACTOR_ID }),
      }),
    disposition,
  );
}

async function runBind(request: VerbRequest<"bind">, runtime: CliRuntime): Promise<CliOutcome> {
  const { input, output } = request;
  if (input.forkOf !== undefined || input.terms === undefined) return invokeAndFinish(request, runtime);
  const markdown = input.terms;
  try {
    const answer = await runtime.facet.run("bind", input, { signal: runtime.signal });
    const completion = { kind: "returned" as const, value: answer };
    const draft = answer.kind === "refused" ? await bindDraftReceipt(runtime.draftWorld, markdown) : undefined;
    const disposition = classifyVerb("bind", completion);
    return emit(
      output,
      answer,
      () =>
        `${renderVerb("bind", input, completion, { ...displayContext(), disposition })}${draft === undefined ? "" : `\n${renderBindDraftReceipt(draft)}`}`,
      disposition,
    );
  } catch (error) {
    if (!isKeiyakuError(error, "contract-document")) throw error;
    throw new BindDraftError(
      error,
      await bindDraftReceipt(() => resolveInvocationCwd(runtime.recoveryCoordinates), markdown),
    );
  }
}

export async function runContractRequest(request: VerbRequest, runtime: CliRuntime): Promise<CliOutcome> {
  if (request.name === "bind") return runBind(request, runtime);
  if (request.name === "arc") {
    try {
      return await invokeAndFinish(request, runtime);
    } catch (error) {
      if (!isKeiyakuError(error, "arc-document")) throw error;
      const completion = { kind: "threw" as const, error };
      const failure = failureReceipt(error, "arc", runtime.signal);
      const { disposition } = failure;
      return emit(
        request.output,
        failure,
        () => renderVerb("arc", request.input, completion, { ...displayContext(), disposition, failure }),
        disposition,
      );
    }
  }
  if (request.name === "review" && isBlankInput(request.input.summary))
    throw new CliUsageError("review requires a nonblank summary");
  return invokeAndFinish(request, runtime);
}
