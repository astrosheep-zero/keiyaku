import { Debts, Keiyaku, World, type DebtShowResult, type DebtUpdateResult } from "@astrosheep/keiyaku";

const facet = Keiyaku.for({ cwd: "/tmp", environment: {} });
const catalogue = facet.ls({ selector: "debt/", lifecycle: "all" });
const one = facet.show({ selector: "debt/example" });
const completed: Promise<DebtUpdateResult> = facet.debtUpdate({ id: "debt/example", state: "done" });

async function native(world: import("@astrosheep/keiyaku").WorldRoot) {
  const debts = Debts.of(world);
  const debt = debts.debt("debt/example");
  const batch: DebtShowResult = await debts.read({ ids: [debt.id, "debt/peer"] });
  await debt.read();
  await debt.update({ note: "replacement", state: "open" });
  return batch;
}
function firstFound(items: DebtShowResult["items"]): Extract<DebtShowResult["items"][number], { kind: "found" }> | undefined {
  const first = items[0];
  return first?.kind === "found" ? first : undefined;
}
async function selectedTitles() {
  const result = await catalogue;
  return result.kind === "debt-catalogue" && !("absent" in result) ? result.rows.map(row => row.title) : undefined;
}
void [one, completed, native, firstFound, selectedTitles, World];
