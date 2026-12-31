import type { ContractId } from "../core/facts/types.js";
import { KeiyakuError } from "../errors.js";
import { lifecycleSelection } from "../bounded-list.js";
import { withGitDecodeChannel } from "../git/read-observation.js";
import { contractCatalogueOperation, type RepositoryScope } from "../protocol/operations.js";
import { resolveContract } from "./contract-address.js";
import { bindKei } from "./contract-creation.js";
import type { BindOutcome } from "./contract-outcomes.js";
import {
  captureLocalContractComposition,
  derivedHooks,
  type LocalContractCompositionCapture,
} from "./contract-settings.js";
import type {
  BindInput,
  ContractList,
  ContractListInput,
  ContractResolveInput,
  ContractResolution,
  KeisOptions,
} from "./contract-types.js";
import { callerContractId, requireInput } from "./input.js";
import {
  validateContractWait,
  waitContractLocal,
  type ContractWaitInput,
  type ContractWaitResult,
} from "./contract-wait.js";
import { createKeiHandle, type Kei } from "./kei.js";
import { readContractValue } from "./outcome.js";
import { reconcileLocal, type ReconcileCompletion, type RepoReconcileReport } from "./reconcile.js";
import { scopeForRepo, type Repo } from "./repo.js";

export type ReconcileInput = Readonly<{ contract?: string; retryHooks?: boolean }>;
export interface KeisReconcile {
  (input: ReconcileInput & Readonly<{ contract: string }>): Promise<ReconcileCompletion>;
  (input: ReconcileInput & Readonly<{ contract?: undefined }>): Promise<RepoReconcileReport>;
  (input: ReconcileInput): Promise<ReconcileCompletion | RepoReconcileReport>;
}

export type Keis = Readonly<{
  bind(input: BindInput): Promise<BindOutcome>;
  kei(id: ContractId): Kei;
  resolve(input: ContractResolveInput): Promise<ContractResolution>;
  list(input?: ContractListInput): Promise<ContractList>;
  wait(input: ContractWaitInput): Promise<ContractWaitResult>;
  reconcile: KeisReconcile;
}>;

/** Captures one Repo and immutable Contract settings. */
export const Keis = Object.freeze({
  of(repo: Repo, input?: KeisOptions): Keis {
    const composition = captureLocalContractComposition(input);
    const scope = scopeForRepo(repo);
    return Object.freeze({
      bind: (operation: BindInput) => bindKei(scope, operation, composition),
      kei: (id: ContractId) => {
        if (typeof id !== "string") throw new KeiyakuError("invalid-input", "contract ID must be a string");
        return createKeiHandle(callerContractId(id), scope, composition);
      },
      resolve: (operation: ContractResolveInput) => resolveContract(scope, operation),
      list: async (operation: ContractListInput = {}) => {
        const values = requireInput(operation, "Keis.list input", ["selection", "limit"]);
        const selection = lifecycleSelection(values.selection);
        const limit = values.limit;
        if (limit !== undefined && typeof limit !== "number")
          throw new KeiyakuError("invalid-input", "Contract list limit must be a number");
        return listKeis(scope, { selection, ...(limit === undefined ? {} : { limit }) });
      },
      wait: async (operation: ContractWaitInput) => await waitContractLocal(validateContractWait(scope, operation)),
      reconcile: reconcileKeiyaku(scope, composition),
    });
  },
});

/**
 * The one public repair entry: an explicit Repo proves the Git world, the captured composition
 * supplies its Settings-derived hooks, and the same operation-local retryHooks choice stays
 * available. Omitted contract reconciles the complete world; a supplied one reconciles that
 * addressed Contract.
 */
function reconcileKeiyaku(scope: RepositoryScope, composition: LocalContractCompositionCapture): KeisReconcile {
  function run(input: ReconcileInput & Readonly<{ contract: string }>): Promise<ReconcileCompletion>;
  function run(input: ReconcileInput & Readonly<{ contract?: undefined }>): Promise<RepoReconcileReport>;
  function run(input: ReconcileInput): Promise<ReconcileCompletion | RepoReconcileReport>;
  async function run(input: ReconcileInput): Promise<ReconcileCompletion | RepoReconcileReport> {
    const values = requireInput(input, "Keis.reconcile input", ["contract", "retryHooks"]);
    const contract = values.contract;
    if (contract !== undefined && typeof contract !== "string")
      throw new KeiyakuError("invalid-input", "contract must be a string");
    if (values.retryHooks !== undefined && typeof values.retryHooks !== "boolean")
      throw new KeiyakuError("invalid-input", "retryHooks must be a boolean");
    const hooks = derivedHooks(composition);
    return await reconcileLocal(
      scope,
      hooks,
      values.retryHooks ?? false,
      contract === undefined ? undefined : callerContractId(contract),
    );
  }
  return run;
}

export async function listKeis(
  scope: RepositoryScope,
  input: ContractListInput,
  ids?: ReadonlySet<ContractId>,
): Promise<ContractList> {
  const { selection = "active", limit } = input;
  return readContractValue(() =>
    withGitDecodeChannel(scope, (channel) =>
      contractCatalogueOperation({
        scope,
        channel,
        selection,
        ...(ids === undefined ? {} : { ids }),
        ...(limit === undefined ? {} : { limit }),
      }),
    ),
  );
}
