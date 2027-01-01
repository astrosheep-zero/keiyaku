/**
 * The package root exposes native products and named domain types.
 * Validators and private construction, execution, and storage stay with owners.
 */
export { AkumaHost } from "./body-host.js";
export type { AkumaHostScope } from "./body-host.js";
export { Kei } from "./library/kei.js";
export type { Guidance } from "./library/kei.js";
export type { Delivery } from "./library/contract-outcomes.js";
export type { LifecycleSelection } from "./bounded-list.js";
export { Keiyaku } from "./library/keiyaku.js";
export type { KeiyakuFor } from "./library/keiyaku.js";
export type { InvocationExecution } from "./library/keiyaku-identity.js";
export { Attribution } from "./attribution/index.js";
export type {
  AttributionActionKind,
  AttributionActionRecord,
  AttributionEntityFamily,
  AttributionOrigin,
  ExecutionAttribution,
  ListActionsFilter,
} from "./attribution/index.js";
export type {
  KeiyakuRunOptions,
  VerbName,
  VerbInput,
  VerbOutput,
  VerbProgress,
  VerbRunFor,
} from "./library/keiyaku-verbs.js";
export { Keis } from "./library/contract-creation.js";
export type { KeisReconcile, ReconcileInput } from "./library/contract-creation.js";
export { KeiyakuError, isKeiyakuError } from "./errors.js";
export type { KeiyakuErrorCode, KeiyakuErrorCategory, KeiyakuErrorOptions } from "./errors.js";
export type { FailureReceipt, RecoverySnapshot, MovementEffect } from "./library/outcome.js";
export type { PlacementReceipt } from "./protocol/completion.js";
export { Repo } from "./library/repo.js";
export { Akuma } from "./akuma/index.js";
export type {
  AkumaCaller,
  ActivityHistory,
  AkumaId,
  AkumaHistoryOptions,
  AkumaHistoryPageOptions,
  SurveillanceAudience,
  AkumaHostOptions,
  AkumaWaitOptions,
  AkumaWaitOutcome,
  AkumaReportOptions,
  AkumaReportResult,
  AkumaSignalOptions,
  AkumaStatus,
  AkumaStreamSnapshot,
  AkumaTellOptions,
  AkumaTellResult,
  AkumaNameCatalog,
  AkumaNameCatalogInput,
  KillEvidence,
} from "./akuma/index.js";
export type { TellObserver } from "./akuma/akuma-selection-execution.js";
export type { TellImageInput, TellImageMimeType } from "./akuma/heart/facts.js";
export type { LiveStatusObservation } from "./akuma/akuma-observe.js";
export type { ContractId, ContractState } from "./core/facts/types.js";
export { Kanshi } from "./kanshi/index.js";
export type {
  KanshiScopeInput,
  KanshiBoardOptions,
  KanshiCountsReport,
  KanshiCountsOptions,
  ContractStatus,
  RegionResult,
  KanshiContractReport,
  KanshiRegionSelection,
  KanshiReport,
  RegionRead,
} from "./kanshi/index.js";
export { Akumas } from "./library/akumas.js";
export type {
  AliasBinding,
  AkumaAddressInput,
  AkumaNamesInput,
  AkumaAliasesInput,
  AkumaHistoryInput,
  AkumaHistoryResult,
  AkumaKillInput,
  AkumaKillResult,
  AkumaList,
  AkumaListInput,
  AkumaObservation,
  AkumaReconcileInput,
  AkumaReconcileResult,
  AkumaTellInput,
  AkumaWaitInput,
  AkumaWaitResult,
  ForkInput,
  ForkResult,
  SpawnInput,
  SpawnResult,
} from "./library/akumas.js";
export type { ContractWaitInput, ContractWaitOptions, ContractWaitResult } from "./library/contract-wait.js";
export type {
  AbandonOutcome,
  AmendOutcome,
  DeliveryPreviewInput,
  DeliveryPreviewOutcome,
  BindOutcome,
  DeliverOutcome,
  MutationObservation,
  ReviewOutcome,
  VerifyOutcome,
} from "./library/contract-outcomes.js";
export type {
  AbandonInput,
  AmendEdit,
  AmendInput,
  BindInput,
  ContractHistory,
  ContractHistoryInput,
  ContractList,
  ContractListInput,
  ContractResolveInput,
  ContractResolution,
  DeliverInput,
  KeisOptions,
  ReviewInput,
  VerifyInput,
  Gate,
} from "./library/contract-types.js";
export { nukeKeiyaku as nuke } from "./library/nuke.js";
export type { NukeInput, NukeResult } from "./library/nuke.js";
export type { ReconcileCompletion, RepoReconcileReport } from "./library/reconcile.js";
export type { RepoAtOptions } from "./library/repo.js";
export type { ExecutionObservation, ExecutionObserver } from "./protocol/execution-observation.js";
export type { ContractObservation } from "./protocol/read/status.js";
export { Settings } from "./settings.js";
export type { SettingsInput, SettingsNamespaceView, SettingsJsonValue } from "./settings.js";
export { Debts } from "./debt/index.js";
export type {
  AddDebtDocumentInput,
  AddDebtInput,
  Debt,
  DebtBatchResult,
  DebtBodyEdit,
  DebtCatalogue,
  DebtDoctorReport,
  DebtId,
  DebtList,
  DebtMutationResult,
  DebtNeedId,
  DebtReadResult,
  DebtShowResult,
  DebtUpdateResult,
  ExternalNeedState,
  UpdateDebtInput,
} from "./debt/index.js";
export { World } from "./world.js";
export type { WorldInput, WorldResolution, WorldResolutionInput, WorldRoot } from "./world.js";
