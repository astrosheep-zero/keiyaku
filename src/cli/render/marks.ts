import type { AkumaLife } from "../../akuma/heart/index.js";
import type { DebtDisposition } from "../../debt/board.js";
import type { DebtState } from "../../debt/document.js";
import {
  hasKnownContractBlocker,
  hasNegativeContractEvidence,
  hasUnmetContractGate,
  type ContractKanshiRow,
} from "../../kanshi/report.js";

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

export type BoardAkumaLiveness = Readonly<{
  lifeById: ReadonlyMap<string, AkumaLife | "unborn" | "stillborn">;
  unavailable: boolean;
  incomplete: boolean;
  pagedComplete: boolean;
}>;

function effectiveLinkLife(
  link: NonNullable<ContractKanshiRow["akumas"]>[number],
  akumas: BoardAkumaLiveness,
): AkumaLife | "unborn" | "stillborn" | undefined {
  if (link.life !== undefined) return link.life;
  const observed = akumas.lifeById.get(link.id);
  if (observed !== undefined) return observed;
  return akumas.pagedComplete ? "running" : undefined;
}

/** Marks summarize supplied board evidence; they do not decide status or placement. */
export function contractBoardMark(
  row: ContractKanshiRow,
  dispatchIncomplete: boolean,
  akumas: BoardAkumaLiveness,
): string {
  if (!row.delivered) {
    const links = row.akumas;
    if (links !== undefined && links.length > 0) {
      const lives = links.map((link) => effectiveLinkLife(link, akumas));
      if (lives.some((life) => life === "running")) return "●";
      if (lives.some((life) => life === "stranded" || life === "untidy" || life === "stillborn")) return "!";
      if (lives.some((life) => life === "hung")) return "?";
    }
    const livenessUnknown =
      dispatchIncomplete ||
      (links !== undefined &&
        links.length > 0 &&
        (akumas.unavailable ||
          (akumas.incomplete && links.some((link) => effectiveLinkLife(link, akumas) === undefined))));
    if (livenessUnknown) return "?";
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
