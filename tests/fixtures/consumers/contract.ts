import {
  Kei, Keis, Repo, KeiyakuError, isKeiyakuError,
  type AkumaId, type AkumaTellResult, type BindInput, type BindOutcome, type ContractId,
  type ContractObservation, type ContractResolution, type ContractResolveInput,
  type DeliverOutcome, type Delivery, type DeliveryPreviewInput, type DeliveryPreviewOutcome,
  type KeisOptions, type KeiyakuErrorCategory, type KeiyakuErrorCode, type KeiyakuErrorOptions,
  type ReviewInput, type ReviewOutcome, type SpawnResult, type VerifyInput, type VerifyOutcome,
} from "@astrosheep/keiyaku";

declare const repo: Repo;
declare const id: ContractId;
declare const terms: string;
const input: BindInput = { terms, after: [id], gates: ["reviewed"] };
const targetlessInput: BindInput = { terms, target: null };
// @ts-expect-error a target is a branch name or an explicit absence, never another value
const invalidTarget: BindInput = { terms, target: 7 };
const bound: BindOutcome = await Keis.of(repo).bind(input);
if (bound.kind === "accepted") void [bound.kei satisfies Kei, bound.contractId, bound.worktreePath];
const selected = Keis.of(repo).kei(id);
const previewInput: DeliveryPreviewInput = { includeDirty: true, showDiff: true, signal: new AbortController().signal };
const preview: DeliveryPreviewOutcome = await selected.previewDelivery(previewInput, { observe: () => {} });
if (preview.kind === "ready") void [preview.candidate, preview.integration, preview.contentId, preview.scope, preview.unmetGates];
if (preview.kind === "blocked") void preview.reason.kind;
// @ts-expect-error preview cannot accept mutation-only options
selected.previewDelivery({ overwrite: true });
const resolveInput: ContractResolveInput = { selector: "kei/example", cwd: "/explicit/worktree" };
const resolution: ContractResolution = await Keis.of(repo).resolve(resolveInput);
if (resolution.kind === "resolved") void Keis.of(repo).kei(resolution.id);
if (resolution.kind === "refused") void resolution.refusal.kind;
const verifyInput: VerifyInput = { index: 1, includeDirty: true, signal: new AbortController().signal };
const verified: VerifyOutcome = await selected.verify(verifyInput, { observe: () => {} });
if (verified.kind === "accepted") {
  void verified.snapshot;
  verified.checks.forEach((check) => void [check.index, check.requirement, check.status === "stopped" ? check.status : check.admission]);
}
// @ts-expect-error Verification indexes are numbers at the public boundary
selected.verify({ index: "1" });
const cancellable: ReviewInput = { verdict: "satisfied", summary: "Consumer review passed", signal: new AbortController().signal };
// @ts-expect-error review testimony requires a summary
const missingReviewSummary: ReviewInput = { verdict: "satisfied" };
const reviewed: ReviewOutcome = await selected.review(cancellable, { observe: async (event) => void event.kind });
if (reviewed.kind === "accepted") void [reviewed.placement, reviewed.errors, reviewed.warnings, reviewed.verdict, reviewed.subject];
if (reviewed.kind === "refused") void reviewed.reason.kind;
// @ts-expect-error only delivery can return handoff
const reviewHandoff: ReviewOutcome = { ...reviewed, kind: "handoff" };
declare const delivered: DeliverOutcome;
if (delivered.kind === "accepted") void [delivered.candidate, delivered.integration, delivered.contentId, delivered.admission];
if (delivered.kind === "handoff") void [delivered.handoffBase, delivered.targetHead, delivered.conflictPaths];
declare const outcome: NonNullable<KeiyakuError["outcome"]>;
declare const spawn: SpawnResult;
declare const tell: AkumaTellResult;
const errorOptions: KeiyakuErrorOptions = { outcome, spawn, tell, cause: new Error("native") };
const error = new KeiyakuError("internal", "failure", errorOptions);
const category: KeiyakuErrorCategory = error.category;
const receipts: [NonNullable<KeiyakuError["outcome"]> | undefined, SpawnResult | undefined, AkumaTellResult | undefined] = [error.outcome, error.spawn, error.tell];
const code: KeiyakuErrorCode = "akuma-observation";
const specialized = new KeiyakuError("internal", "unavailable", { code });
if (isKeiyakuError(specialized, "akuma-observation")) void [specialized.id satisfies AkumaId | undefined, specialized.diagnostic satisfies string | undefined];
// @ts-expect-error direct evidence remains readonly
error.outcome = outcome;
// @ts-expect-error direct evidence remains readonly
error.spawn = spawn;
// @ts-expect-error direct evidence remains readonly
error.tell = tell;

const local: KeisOptions = {};
Keis.of(repo, local).kei(id).review(cancellable);
const observed: ContractObservation = await Keis.of(repo).kei(id).observe();
if (observed.kind === "contract")
  void [
    observed.gates?.map(({ gate, current }) => [gate, current]),
    observed.gateDetails?.map(({ gate, requirement, current }) => [gate, requirement, current]),
  ];
const reconciled = await Keis.of(repo).reconcile({ contract: id });
if (reconciled.kind === "contract") void [reconciled.effects, reconciled.errors, reconciled.warnings];
const worldReconciled = await Keis.of(repo).reconcile({ retryHooks: true });
void worldReconciled.kind;
const guidance = await selected.guidance();
if (guidance.kind === "present") void guidance.guidance;
const history = await selected.history({ item: "1" });
if (history.kind === "contract-exact" && (history.event.kind === "bind" || history.event.kind === "amend"))
  void [history.event.document, history.event.gates, history.event.after];

// @ts-expect-error constructor is private
new Kei();
// @ts-expect-error Repo requires a positional coordinate
Repo.at({ path: "." });
// @ts-expect-error an omitted coordinate is never read from an ambient directory
Repo.at();
// @ts-expect-error a selected handle cannot switch repositories during an operation
selected.review({ ...cancellable, repo });
// @ts-expect-error binding must contain Markdown or a fork source
Keis.of(repo).bind({});
// @ts-expect-error selectors require branded Contract identities
Keis.of(repo).kei("kei/unbranded");
// @ts-expect-error prerequisite identities cannot be unbranded strings
Keis.of(repo).bind({ terms, after: ["kei/unbranded"] });
// @ts-expect-error a Repo cannot act as an alternative construction facade
repo.bind(input);
// @ts-expect-error a Delivery review takes an input object
(null as unknown as Delivery).review("satisfied");
void selected.amend({ reason: "Clear gates", gates: [] });
void selected.abandon({ reason: "Superseded" });
// @ts-expect-error a native amendment requires a reason
selected.amend({ gates: [] });
// @ts-expect-error abandonment takes an options object
selected.abandon("manual");
void [
  bound,
  targetlessInput,
  invalidTarget,
  previewInput,
  resolveInput,
  reviewed,
  reviewHandoff,
  category,
  receipts,
  specialized,
  reconciled,
  guidance,
  history,
  worldReconciled,
];
