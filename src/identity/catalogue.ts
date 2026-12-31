export function normalizeCatalogueSelector(selector: string): string {
  if (selector === "kei" || selector === "kei/*") return "kei/";
  if (selector === "debt" || selector === "debt/*") return "debt/";
  if (selector === "aku") return "aku/";
  if (/^aku\/[^/]+\/?$/u.test(selector)) return `${selector.replace(/\/$/u, "")}/*`;
  return selector;
}
