import type { AkumaNameCatalog } from "../../index.js";
import type { ContractCatalogue } from "../../protocol/read/status.js";
import type { ContractKanshiRow } from "../../kanshi/report.js";
import { lifecycleWord } from "./contract-observation.js";
import { emptyCatalogue, safeText } from "./terminal.js";

/** Native catalogue facts shared by standalone lists and World. */
export function contractRowLines(row: ContractKanshiRow): readonly string[] {
  return [
    `${safeText(row.id)} · ${lifecycleWord(row.phase)} · ${safeText(row.title ?? "title unavailable")}`,
    `  delivery ${row.delivered === true ? "present" : "absent"}`,
    ...(row.debt === undefined ? [] : [`  debt  ${safeText(row.debt)}`]),
  ];
}

export function renderContractCatalogue(list: ContractCatalogue): string {
  const rows = list.rows ?? [];
  const skipped =
    list.skipped === undefined ? [] : [`! ${list.skipped} journal${list.skipped === 1 ? "" : "s"} skipped`];
  if (rows.length === 0) {
    return skipped.length === 0 ? emptyCatalogue("contracts") : ["CONTRACTS", "", ...skipped].join("\n");
  }
  return [
    "CONTRACTS",
    ...(skipped.length === 0 ? [] : ["", ...skipped]),
    "",
    ...rows.flatMap(contractRowLines),
    ...(list.more === true ? ["…"] : []),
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
