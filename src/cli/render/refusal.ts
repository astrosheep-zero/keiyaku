import type { ContractId } from "../../index.js";
import type { KeiyakuRefusal } from "../../library/contract-outcomes.js";
import type { BindDraftReceipt } from "../draft.js";
import { reasonLines } from "./receipt.js";
import { contractOperationName } from "./contract-observation.js";
import { formatNextCall, kindWords, safeText, type RecoveryCall } from "./terminal.js";

type RenderableRefusal = KeiyakuRefusal | Readonly<{ kind: "invalid-document"; diagnostic: string }>;

export function callLines(next: RecoveryCall | undefined): string[] {
  return next === undefined ? [] : [`  available  ${formatNextCall(next)}`];
}

export function refusalRecoveryLines(
  reason: Readonly<{ kind: string; submodules?: readonly string[] }>,
  call: Exclude<RecoveryCall, { verb: "ls" }>,
): string[] {
  if (reason.kind === "dirty-workspace") {
    if ((reason.submodules?.length ?? 0) > 0) return ["  capture  unavailable with submodule changes"];
    if (call.input.includeDirty !== true) return callLines({ ...call, input: { ...call.input, includeDirty: true } });
  }
  if (
    reason.kind === "integration-conflict" &&
    call.verb === "deliver" &&
    call.input.dryRun !== true &&
    call.input.materializeConflict !== true
  ) {
    return callLines({ verb: call.verb, input: { ...call.input, materializeConflict: true, includeDirty: true } });
  }
  return [];
}

export function renderStructuredRefusal(verb: string, reason: string, facts: readonly string[] = []): string {
  return [`\u00d7 ${contractOperationName(verb)} refused`, ...refusalFacts(reason, facts)].join("\n");
}

function refusalFacts(reason: string, facts: readonly string[]): string[] {
  return [`  reason  ${safeText(reason)}`, ...facts.map((value) => `  ${safeText(value)}`)];
}

export function nukeConfirmationFacts(world: string, confirmation: string | undefined): string[] {
  return [
    `world  ${world}`,
    ...(confirmation === undefined ? [] : [`confirmation  ${confirmation}`]),
    `option  keiyaku nuke --confirm '${world.replaceAll("'", "'\"'\"'")}'`,
  ];
}

/** Invocation assembly only; native stop selection belongs to receipt. */
export function renderRefusal(
  refused: Readonly<{ operation: string; contract?: ContractId; refusal: RenderableRefusal }>,
  draft?: BindDraftReceipt,
): string {
  const { refusal, operation } = refused;
  const name = contractOperationName(operation);
  const identity = refused.contract === undefined ? "" : `  ${safeText(refused.contract)}`;
  const lines = [`× ${name} refused${identity}`];
  if (refusal.kind === "nuke-confirmation-required" || refusal.kind === "nuke-confirmation-mismatch") {
    const confirmation = refusal.kind === "nuke-confirmation-mismatch" ? refusal.confirmation : undefined;
    lines.push(...refusalFacts(kindWords(refusal.kind), nukeConfirmationFacts(refusal.world, confirmation)));
  } else lines.push(...reasonLines(refusal, "reason"));
  if (draft !== undefined) lines.push(renderBindDraftReceipt(draft));
  return lines.join("\n");
}

export function renderBindDraftReceipt(receipt: BindDraftReceipt): string {
  return [
    ...(receipt.path === undefined ? [] : [`  draft  ${safeText(receipt.path)}`]),
    ...(receipt.warning === undefined ? [] : [`! draft warning  ${safeText(receipt.warning)}`]),
  ].join("\n");
}
