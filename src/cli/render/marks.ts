import type { AkumaLife } from "../../akuma/heart/lifecycle.js";
import type { DebtDisposition } from "../../debt/board.js";
import type { DebtState } from "../../debt/document.js";
import {
  hasKnownContractBlocker,
  hasNegativeContractEvidence,
  hasUnmetContractGate,
  type ContractBoardEvidence,
} from "../../kanshi/board-facts.js";

export type DebtMarkWord = DebtDisposition | DebtState | "missing";

function unreachable(value: never): never {
  throw new Error(`unhandled Debt mark word: ${String(value)}`);
}

/** Akuma life marks are one vocabulary; render surfaces consume and never re-derive them. */
export function akumaMark(life: AkumaLife | "unborn" | "stillborn"): string {
  switch (life) {
    case "running":
      return "●";
    case "asleep":
    case "unborn":
      return "○";
    case "stranded":
    case "untidy":
    case "stillborn":
      return "!";
    case "killed":
      return "×";
    case "hung":
      return "?";
    default:
      return unreachable(life);
  }
}

export function contractBoardMark(
  row: ContractBoardEvidence &
    Readonly<{ delivered?: true; akumas?: readonly Readonly<{ life?: AkumaLife | "unborn" | "stillborn" }>[] }>,
  dispatchIncomplete: boolean,
): string {
  if (!row.delivered) {
    const lives = row.akumas?.map(({ life }) => life) ?? [];
    if (lives.includes("running")) return "\u25cf";
    if (lives.some((life) => life === "stranded" || life === "untidy" || life === "stillborn")) return "!";
    if (dispatchIncomplete || lives.includes("hung") || lives.includes(undefined)) return "?";
    return hasKnownContractBlocker(row) ? "‖" : "○";
  }
  if (hasNegativeContractEvidence(row)) return "✗";
  if (hasKnownContractBlocker(row)) return "‖";
  return hasUnmetContractGate(row) ? "⧗" : "○";
}

/** The board's derived dispositions have their own exhaustive source lock. */
export function debtDispositionMark(disposition: DebtDisposition): string {
  switch (disposition) {
    case "ready":
      return "○";
    case "blocked":
      return "‖";
    case "done":
      return "✓";
    case "drop":
      return "×";
    default:
      return unreachable(disposition);
  }
}

/** Document states and missing references reuse the board marks where they overlap. */
export function debtMark(word: DebtMarkWord): string {
  switch (word) {
    case "open":
      return "○";
    case "missing":
      return "!";
    case "ready":
    case "blocked":
    case "done":
    case "drop":
      return debtDispositionMark(word);
    default:
      return unreachable(word);
  }
}
