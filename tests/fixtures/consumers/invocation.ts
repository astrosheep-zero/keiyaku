import {
  AkumaHost, Keis, Keiyaku, nuke,
  type AkumaHostScope, type BindOutcome, type Kei, type KeisOptions, type KeisReconcile,
  type KeiyakuRunOptions, type Repo, type VerbInput, type WorldRoot,
} from "@astrosheep/keiyaku";

declare const repo: Repo;
declare const world: WorldRoot;
const host: AkumaHostScope = AkumaHost.inProcess();
const close: Promise<void> = host.close();
const policy: KeisOptions = {};
const reconcile: KeisReconcile = Keis.of(repo, policy).reconcile;
const api = Keiyaku.for({ cwd: "/explicit/cwd", environment: {} });
const run: KeiyakuRunOptions = { signal: AbortSignal.abort() };
const bind: Promise<BindOutcome> = api.bind({ terms: "terms" }, run);
void bind.then((answer) => { if (answer.kind === "accepted") { const handle: Kei = answer.kei; void handle.id; } });
void [
  api.deliver(), api.verify(), api.abandon(), api.show(), api.show({}), api.show({ selector: "kei/example" }),
  api.status(), api.status({}), api.reconcile(), api.whoami(),
  api.run("show"), api.run("show", {}), api.run("status"), api.run("status", {}),
  api.run("amend", { reason: "Clear gates", gates: [] }), api.run("deliver", undefined, run), api.run("verify"),
  api.run("abandon"), api.run("abandon", { reason: "Superseded" }),
  api.run("reconcile"), api.run("debt.doctor"), api.run("kanshi"), api.run("region"),
  api.run("whoami"), api.run("settings"), api.run("nuke"),
  api.settings(), api.nuke(), api.kanshi(), api.region(), api.debtDoctor(),
  api.debtAdd({ title: "caller" }, run), api.debtAddDocument({ markdown: "document" }, run),
  api.debtUpdate({ debt: "debt/caller", note: "update" }, run),
  api.kill({ selector: "aku/worker/*" }), api.tell({ selector: "@worker", prompt: "go", wait: "30s" }),
  reconcile, close,
];
// @ts-expect-error generic amendment requires explicit business input
api.run("amend");
// @ts-expect-error an amendment requires a reason
api.amend({ target: null });
// @ts-expect-error abandonment takes reason, not note
api.abandon({ note: "legacy" });
// @ts-expect-error review requires explicit business input
api.review();
// @ts-expect-error generic review also requires an input argument
api.run("review");
// @ts-expect-error id is not an invocation show input
api.show({ id: "kei/example" });
// @ts-expect-error invocation Tell only observes for a duration
api.tell({ selector: "@worker", prompt: "go", wait: true });
// @ts-expect-error public reset has one business input
nuke({ world }, {});
// @ts-expect-error host scope carries no launch capability
host.launcher;
// @ts-expect-error cancellation belongs to execution
const add: VerbInput<"debt.add"> = { title: "caller", signal: run.signal };
// @ts-expect-error cancellation belongs to execution
const document: VerbInput<"debt.addDocument"> = { markdown: "document", signal: run.signal };
// @ts-expect-error cancellation belongs to execution
const update: VerbInput<"debt.update"> = { debt: "debt/caller", note: "note", signal: run.signal };
void [bind, add, document, update];
