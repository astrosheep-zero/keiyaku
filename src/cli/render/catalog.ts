import type { AkumaNameCatalog } from "../../index.js";
import type { ContractCatalogue, ContractSummary } from "../../protocol/read/status.js";
import { lifecycleWord } from "./contract-observation.js";
import { BOARD_ROW_INDENT, boardRowPrefix, emptyCatalogue, safeText } from "./terminal.js";

function contractRowLines(row: ContractSummary): readonly string[] {
  const active = row.phase === "bound";
  const delivered = row.delivered === true;
  const mark = row.phase === "claimed" ? "✓" : row.phase === "abandoned" ? "×" : delivered ? "⧗" : "○";
  const delivery = delivered && row.phase !== "claimed" ? " · delivered" : active ? " · undelivered" : "";
  return [
    `${boardRowPrefix(mark)}${safeText(row.title ?? "title unavailable")}`,
    `${BOARD_ROW_INDENT}${safeText(row.id)} · ${lifecycleWord(row.phase)}${delivery}`,
  ];
}

export function renderContractCatalogue(list: ContractCatalogue): string {
  const rows = list.rows ?? [];
  const skipped =
    list.skipped === undefined ? [] : [`  ! ${list.skipped} journal${list.skipped === 1 ? "" : "s"} skipped`];
  if (rows.length === 0 && skipped.length === 0 && list.more !== true) return emptyCatalogue("contracts");
  return [
    "CONTRACTS",
    ...rows.flatMap((row) => ["", ...contractRowLines(row)]),
    ...skipped,
    ...(list.more === true ? ["  …"] : []),
  ].join("\n");
}

export function renderAkumaNameCatalogue(list: AkumaNameCatalog): string {
  const rows = list.rows ?? [];
  if (rows.length === 0) return emptyCatalogue("akuma names");
  return [
    "AKUMA NAMES",
    "",
    ...rows.flatMap((row) => {
      const facts = [
        ...(row.model === undefined ? [] : [safeText(row.model)]),
        ...(row.description === undefined ? [] : [safeText(row.description)]),
      ];
      return [safeText(row.name), ...(facts.length === 0 ? [] : [`  ${facts.join(" — ")}`])];
    }),
    ...(list.more === true ? ["…"] : []),
  ].join("\n");
}
