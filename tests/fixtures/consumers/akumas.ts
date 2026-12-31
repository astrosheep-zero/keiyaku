import {
  isKeiyakuError, Akuma, AkumaHost, Akumas, Keis, nuke,
  type AkumaAliasesInput, type AkumaHostOptions, type AkumaHostScope, type AkumaId,
  type AkumaList, type AkumaListInput, type AkumaNameCatalog, type AkumaNameCatalogInput,
  type AliasBinding, type KeisOptions, type Repo, type WorldRoot,
} from "@astrosheep/keiyaku";

declare const world: WorldRoot;
declare const aku: AkumaId;
declare const repo: Repo;
declare const nativeError: unknown;
const catalogueInput: AkumaNameCatalogInput = { cwd: world, home: "/tmp/keiyaku-consumer-home", limit: 25 };
const catalogue: Promise<AkumaNameCatalog> = Akumas.akumaNames(catalogueInput);
const catalogueRows: AkumaNameCatalog["rows"] = [];
if (isKeiyakuError(nativeError, "akuma-name")) void [nativeError.code satisfies string | undefined, nativeError.searched satisfies readonly string[] | undefined];
const contractPolicy: KeisOptions = {};
void Keis.of(repo, contractPolicy);
const scope: AkumaHostScope = AkumaHost.inProcess({ reportDiagnostic: console.error });
const scoped = Akumas.of(world, scope);
const scopedSingle = scoped.akuma(aku);
const closed: Promise<void> = scope.close();
const host: AkumaHostOptions = { reportDiagnostic: (message) => console.error(message) };
const plural = Akumas.of(world, host);
const scopedCatalogue: Promise<AkumaNameCatalog> = plural.akumaNames({ home: catalogueInput.home!, limit: 25 });
// @ts-expect-error standalone archetype coordinates use cwd
Akumas.akumaNames({ project: world });
// @ts-expect-error bound catalogue already captures its project coordinate
plural.akumaNames({ cwd: world });
const rosterInput: AkumaListInput = { limit: 25, repo };
const roster: Promise<AkumaList> = plural.list(rosterInput);
const row = (await roster).rows?.[0];
const parent: AkumaId | undefined = row?.parentAkumaId;
const aliasInput: AkumaAliasesInput = { akumaIds: [aku, "aku/worker/1234abcd"] };
const aliases: Promise<readonly AliasBinding[]> = plural.aliases(aliasInput);
const status = plural.status({ akuma: aku });
const killed = plural.kill({ akuma: "aku/*/*" });
const waited = plural.wait({ akuma: [aku, "@peer"], completion: "all" });
const single = Akumas.of(world, host).akuma(aku);
const singleStatus = await single.status();
// @ts-expect-error public status is immutable
singleStatus.activity = "changed";
void single.surveillants();
void single.history({ id: "answer" });
if (nativeError instanceof Akuma) void nativeError.id;
// @ts-expect-error the public class keeps its private construction boundary
new Akuma(aku, world, console.error);
const born = plural.spawn({ akumaName: "worker" });
const reset = nuke({ world, confirm: world });
// @ts-expect-error host options are immutable
host.reportDiagnostic = () => {};
// @ts-expect-error diagnostics are a host capability, not an operation input
plural.status({ akuma: aku, reportDiagnostic: () => {} });
// @ts-expect-error diagnostic callback must be callable
Akumas.of(world, { reportDiagnostic: "stderr" }).akuma(aku);

// @ts-expect-error Akumas captures World instead of accepting it per operation
plural.status({ path: world, akuma: aku });
// @ts-expect-error Repo is not inferred from World
plural.status({ akuma: aku, repo: world });
// @ts-expect-error Repo cannot be substituted for the captured World
Akumas.of(repo);
// @ts-expect-error Contract-local policy cannot configure plural Akuma composition
Akumas.of(world, contractPolicy);
// @ts-expect-error the removed execution carrier is not a public input
Akumas.of(world, { execution: {} });
// @ts-expect-error Keis exposes no Akuma creation operation
Keis.of(repo).spawn({ akumaName: "worker", prompt: "not a Contract" });
// @ts-expect-error Debt operations do not enter the World-bound Akumas surface
plural.debt("debt/not-an-akuma");
// @ts-expect-error Contract collection requires a Repo coordinate
Keis.of(world);
// @ts-expect-error nuke is a root operation, not a Keiyaku method
Akuma.nuke({ world, confirm: world });
void [catalogue, catalogueRows, scoped, scopedSingle, closed, scopedCatalogue, parent, aliases, status, killed, waited, single, born, reset];
