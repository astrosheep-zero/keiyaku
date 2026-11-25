import type { AkumaAskResult, AkumaKillResult } from "../../akuma/selection-observation.js";
import type { ForkResult, SpawnResult } from "../../library/akuma-creation.js";
import { actionReceipt, killResultText, askRawAnswer, warningLines } from "./akuma-activity.js";
import { exactIndentedLines, safeText } from "./terminal.js";
import type { AkumaStatus } from "../../akuma/akuma.js";
import type { AkumaId } from "../../akuma/identity.js";

/** A logical live row, encoded as single-cell ASCII for the existing one-row painter. */
export function askFrame(
  elapsedMs: number,
  id: AkumaId,
  alias: string | undefined,
  status?: Pick<AkumaStatus, "life" | "activity" | "activityId">,
): string {
  const subject = alias === undefined ? id : `${id} (${alias})`;
  const clock = `ask ${Math.floor(elapsedMs / 1_000)}s`;
  const last = status === undefined ? "" : ` last ${status.life}`;
  const frame = `${subject} ${clock}${last}${status?.activity === undefined ? "" : ` | activity ${status.activityId} ${status.activity}`}`;
  return frame.replace(/[^ -~]|\\/gu, (character) =>
    character === "\\" ? "\\\\" : `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
}

/** Final native Ask facts, independent of any live observation or caller clock. */
export function askResultText(result: AkumaAskResult, alias: string | undefined): string {
  const mark =
    result.kind === "answered" ? "✓" : result.kind === "deadline" ? "⧗" : result.kind === "unanswered" ? "○" : "!";
  return actionReceipt({
    mark,
    verb: result.kind,
    id: result.akumaId,
    ...(alias === undefined ? {} : { alias }),
    evidence: [
      `input ${result.tellId}`,
      ...warningLines(result.warnings),
      ...(result.kind === "failed"
        ? warningLines(result.errors)
        : result.kind === "invalid-output"
          ? exactIndentedLines(result.diagnostic, "")
          : []),
      ...(result.kind === "invalid-output" ? ["invalid answer", ...exactIndentedLines(result.answer, "")] : []),
    ],
  }).join("\n");
}

/** Shared final text keeps the answer raw unless native controls require context. */
export function renderAskText(result: AkumaAskResult, alias: string | undefined): string {
  const answer = askRawAnswer(result);
  if (answer !== undefined && result.warnings === undefined) return answer;
  return [askResultText(result, alias), ...(answer === undefined ? [] : [answer])].join("\n");
}

type SpawnPresentation = Readonly<{ showCwd?: boolean }>;
export function renderCallText(result: SpawnResult, input: SpawnPresentation = {}, diagnostic?: string): string {
  const evidence = [
    ...(result.contract === undefined ? [] : [safeText(result.contract)]),
    ...(input.showCwd === true || result.kind === "failed" ? [safeText(result.cwd)] : []),
    ...(result.previousAkumaId === undefined ? [] : [`alias moved · previous ${result.previousAkumaId}`]),
    ...(result.tellId === undefined
      ? []
      : [`input ${result.tellId}${result.undelivered === true ? " undelivered" : ""}`]),
    ...(result.turn === undefined ? [] : [result.turn]),
    ...(result.answerState === undefined ? [] : [result.answerState]),
    ...(result.answer === undefined ? [] : exactIndentedLines(result.answer, "")),
    ...warningLines(result.warnings),
    ...(result.kind === "failed" ? warningLines(result.errors) : []),
    ...(diagnostic === undefined ? [] : exactIndentedLines(`reason ${diagnostic}`, "")),
  ];
  return actionReceipt({
    mark: result.kind === "spawned" ? "✓" : "!",
    verb: result.kind === "spawned" ? "spawned" : "born (spawn failed)",
    id: result.akumaId,
    ...(result.alias === undefined ? {} : { alias: result.alias }),
    evidence,
  }).join("\n");
}

export function renderForkText(receipt: ForkResult, input: Readonly<{ akuma: string; at: string }>): string {
  const parent = receipt.parentAkumaId ?? input.akuma;
  if (receipt.kind === "unknown-history" || receipt.kind === "provider-cannot-fork") {
    const reason =
      receipt.kind === "unknown-history"
        ? `${input.at} has no matching retained answered turn`
        : "provider cannot fork";
    return actionReceipt({ mark: "!", verb: "fork", id: parent, evidence: [reason] }).join("\n");
  }
  return actionReceipt({
    mark: receipt.kind === "forked" ? "✓" : "!",
    verb: receipt.kind === "forked" ? "forked" : "fork failed",
    id: receipt.childAkumaId ?? parent,
    evidence: [
      ...(receipt.childAkumaId === undefined ? [] : [`from ${parent}`]),
      ...warningLines(receipt.warnings),
      ...(receipt.kind === "failed"
        ? [
            ...warningLines(receipt.errors),
            ...(receipt.session === undefined ? [] : [`session ${JSON.stringify(receipt.session)}`]),
          ]
        : []),
    ],
  }).join("\n");
}

export function renderKillText(result: AkumaKillResult, alias: string | undefined): string {
  return result.results.map((member) => killResultText(member.id, member.outcome, alias)).join("\n");
}
