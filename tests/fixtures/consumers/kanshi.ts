import {
  Kanshi, Settings,
  type ContractId, type KanshiBoardOptions, type KanshiContractReport, type KanshiCountsReport,
  type KanshiRegionSelection, type KanshiReport, type KanshiScopeInput, type RegionRead,
  type Repo, type SettingsInput, type WorldRoot,
} from "@astrosheep/keiyaku";

const id = "kei/example" as ContractId;
declare const world: WorldRoot;
declare const repo: Repo;
const declarations: KanshiRegionSelection = { kind: "declarations" };
const contract: KanshiRegionSelection = { kind: "contract", contract: id };
const path: KanshiRegionSelection = { kind: "path", patterns: ["src/**", "tests/**"] as [string, ...string[]] };
const overlap = { contractId: id, patterns: [{ mine: "src/**", theirs: "src/cli/**", relation: "theirs-within-mine" as const }] };
const read: RegionRead = { kind: "contract-region", id, patterns: ["src/**"], overlaps: [overlap] };
const input: KanshiScopeInput = { world: null };
const view: Kanshi = Kanshi.of(input);
const regions: Promise<RegionRead> = view.region(path);
const boardOptions: KanshiBoardOptions = { akumaLimit: 10 };
const board: Promise<KanshiReport> = Kanshi.of({ world: null }).board(boardOptions);
const selected: Promise<KanshiContractReport> = Kanshi.of({ world: null }).contract(id);
const exact = await selected;
if (exact.kind === "contract")
  void [
    exact.akumas?.map((edge) => edge.id),
    exact.gates?.map(({ gate, current }) => [gate, current]),
    exact.targetBehind satisfies number | "unknown" | undefined,
  ];
const counts: Promise<KanshiCountsReport> = view.counts();
const count: Awaited<typeof counts>["contracts"] = (await counts).contracts;
if (typeof count === "number") void count.toFixed();
const settingsInput: SettingsInput = { cwd: world, home: "/explicit/home" };
const loaded: Promise<Settings> = Settings.load(settingsInput);
// @ts-expect-error Settings project coordinates use cwd
Settings.load({ root: world });
// @ts-expect-error World and Repo are independent coordinates
Kanshi.of({ world: repo });
// @ts-expect-error overlap selection was deleted
const deletedSelection: KanshiRegionSelection = { kind: "overlap" };
void [declarations, contract, path, overlap, read, input, regions, board, boardOptions, selected, loaded, settingsInput, deletedSelection];
