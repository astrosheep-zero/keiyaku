import { Debts, Keiyaku, World, type DebtShowResult, type DebtUpdateResult } from "@astrosheep/keiyaku";

const facet = Keiyaku.for({ cwd: "/tmp", environment: {} });
const catalogue = facet.ls({ selector: "debt/", lifecycle: "all" });
const one = facet.show({ selector: "debt/example" });
const completed: Promise<DebtUpdateResult> = facet.debtUpdate({ debt: "debt/example", state: "done" });

async function native(world: import("@astrosheep/keiyaku").WorldRoot) {
  const debts = Debts.of(world);
  const debt = debts.debt("debt/example");
  const batch = await debts.read({ ids: [debt.id, "debt/peer"] });
  const addressed: DebtShowResult = await debt.read();
  void addressed;
  await debt.update({ note: "replacement", state: "open" });
  return batch;
}
async function selectedTitles() {
  const result = await catalogue;
  return result.kind === "debt-catalogue" && !("absent" in result) ? result.rows.map(row => row.title) : undefined;
}
void [one, completed, native, selectedTitles, World];
