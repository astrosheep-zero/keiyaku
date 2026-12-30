import type { AkumaKillResult } from "../../akuma/selection-observation.js";
import type { ForkResult, SpawnResult } from "../../library/akuma-creation.js";
import { actionReceipt, killResultText, warningLines } from "./akuma-activity.js";
import { exactIndentedLines, safeText } from "./terminal.js";

type SpawnPresentation = Readonly<{ showCwd?: boolean }>;
export function renderCallText(result: SpawnResult, input: SpawnPresentation = {}, diagnostic?: string): string {
  const evidence = [
    ...(result.contract === undefined ? [] : [safeText(result.contract)]),
    ...(input.showCwd === true || result.kind === "failed" ? [safeText(result.cwd)] : []),
    ...(result.previousAkumaId === undefined ? [] : [`alias moved · previous ${result.previousAkumaId}`]),
    ...(result.undelivered === true ? ["input undelivered"] : []),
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

export function renderForkText(receipt: ForkResult, input: Readonly<{ selector: string; at?: string }>): string {
  const parent = receipt.parentAkumaId ?? input.selector;
  if (receipt.kind === "unknown-history" || receipt.kind === "provider-cannot-fork") {
    const reason =
      receipt.kind === "unknown-history"
        ? input.at === undefined
          ? "no retained answered turn available to fork"
          : `${input.at} has no matching retained answered turn`
        : "provider cannot fork";
    return actionReceipt({ mark: "!", verb: "fork", id: parent, evidence: [reason] }).join("\n");
  }
  return actionReceipt({
    mark: receipt.kind === "forked" ? "✓" : "!",
    verb: receipt.kind === "forked" ? "forked" : "fork failed",
    id: receipt.childAkumaId ?? parent,
    ...(receipt.alias === undefined ? {} : { alias: receipt.alias }),
    evidence: [
      ...(receipt.childAkumaId === undefined ? [] : [`from ${parent}`]),
      ...(receipt.previousAkumaId === undefined ? [] : [`alias moved · previous ${receipt.previousAkumaId}`]),
      ...(receipt.kind === "failed" && receipt.undelivered === true ? ["input undelivered"] : []),
      ...(receipt.turn === undefined ? [] : [receipt.turn]),
      ...warningLines(receipt.warnings),
      ...(receipt.kind === "failed"
        ? [
            ...warningLines(receipt.errors),
            ...(receipt.session === undefined
              ? []
              : [
                  receipt.session.kind === "file"
                    ? `session file ${safeText(receipt.session.sessionFile)}`
                    : `session ${safeText(receipt.session.sessionId)}`,
                ]),
          ]
        : []),
    ],
  }).join("\n");
}

export function renderKillText(result: AkumaKillResult, alias: string | undefined): string {
  return result.results.map((member) => killResultText(member.id, member.outcome, alias)).join("\n");
}
