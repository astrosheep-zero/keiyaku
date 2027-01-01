export function normalizeCatalogueSelector(selector: string): string {
  if (selector === "kei" || selector === "debt" || selector === "aku") return selector + "/";
  if (selector === "names/") return "names";
  if (/^aku\/[^/*]+\/$/u.test(selector)) return selector.slice(0, -1);
  return selector;
}
