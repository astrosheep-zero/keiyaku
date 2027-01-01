import {
  invocationCoordinates,
  repoUse,
  usageError,
  type InvocationCoordinates,
  type RepoUse,
} from "./keiyaku-coordinates.js";
import { isKeiyakuError, formatZodError } from "../errors.js";
import { isRepoCoordinate } from "./repo-policy.js";
import { isAbsolute, resolve } from "node:path";
import { requireOwner, type Owner } from "@astrosheep/square";
import { parseDuration } from "../duration.js";
import { ZodError, type z } from "zod";
import {
  verbs,
  type KeiyakuRunOptions,
  type VerbName,
  type VerbInput,
  type VerbOutput,
  type VerbRunFor,
} from "./keiyaku-verbs.js";
import { canonicalBirthCwd } from "../akuma/call-input.js";
import { observeKanshi, readKanshiRegion } from "../kanshi/read.js";
import type { KanshiRegionSelection } from "../kanshi/report.js";
import { Akumas, akumaBirths, aliasesAt, listAkumas, reconcileAkumas, type AkumaTellResult } from "./akumas.js";
import { resolveAkumaAlias } from "./address.js";
import { waitInvocation } from "./keiyaku-wait.js";
import { deliveryOwner } from "./keiyaku-attribution.js";
import { historyAkuma, killAkuma, statusAkuma, surveilAkuma, tellAkuma } from "./selection.js";
import { captureAkumaHost } from "../body-host.js";
import { canonicalDebtId } from "../debt/identity.js";
import {
  akumaCallerFromEnvironment,
  bestEffortProvenance,
  executionAttributionFromEnvironment,
  validateInvocationExecution,
  whoami,
  type InvocationExecution,
} from "./keiyaku-identity.js";
import { contractId, type ContractId, type JournalEntry } from "../core/facts/types.js";
import { contractIdSchema } from "../git/identity.js";
import { Settings } from "../settings.js";
import { World, type WorldRoot } from "../world.js";
import { errorCategory, withOutcomeReceipt, type ContractVerb } from "./outcome.js";
import { listKeis } from "./contract-composition.js";
import { resolveContractWorktree } from "./contract-address.js";
import { reconcileLocal } from "./reconcile.js";
import { optionalNonblank, optionalSignal } from "./input.js";
import type { RepositoryScope } from "../protocol/operations.js";
export type { InvocationExecution } from "./keiyaku-identity.js";
import { bindPrepared, prepareContractTerms } from "./contract-creation.js";
import { derivedHooks } from "./contract-settings.js";
import {
  abandonContract,
  amendContract,
  createKeiHandle,
  deliverContract,
  previewContract,
  readContractHistoryWithEntries,
  readGuidance,
  reviewContract,
  verifyContract,
} from "./kei.js";
import { scopeForRepo } from "./repo.js";
import type { BindOutcome } from "./contract-outcomes.js";
import { nukeWithGit } from "./nuke.js";
import type { AkumaCaller } from "../akuma/caller.js";
import * as debt from "./keiyaku-debt.js";
import {
  attemptAttributionWrite,
  recordActions,
  fleetEntities,
  listActions,
  type RecordActionInput,
} from "../attribution/index.js";
import type { ContractHistory, ContractHistoryAttribution, ContractJournalRow } from "./contract-types.js";

export type KeiyakuFor = Readonly<{
  cwd: string;
  environment: Readonly<Record<string, string | undefined>>;
  home?: string;
  repo?: string;
  identity?: Readonly<{ owner: Owner; execution?: InvocationExecution }>;
}>;

type ParsedInput<K extends VerbName> = z.output<(typeof verbs)[K]["input"]>;
type EmptyVerb = { [K in VerbName]: {} extends VerbInput<K> ? K : never }[VerbName];

type Executions = {
  [K in VerbName]: (input: ParsedInput<K>, controls: VerbRunFor<K>) => Promise<VerbOutput<K>>;
};

async function historyAliases(history: Extract<ContractHistory, { kind: "contract" }>, world: WorldRoot | null) {
  if (world === null || !history.events.some((event) => event.kind === "dispatch")) return history;
  const aliases = await aliasesAt(world);
  if (aliases.kind !== "present" || aliases.value.length === 0) return history;
  const byAkuma = new Map<string, string[]>();
  for (const binding of aliases.value) {
    const names = byAkuma.get(binding.akumaId) ?? [];
    names.push(binding.alias);
    byAkuma.set(binding.akumaId, names);
  }
  return {
    ...history,
    events: history.events.map((event) => {
      if (event.kind !== "dispatch") return event;
      const names = byAkuma.get(event.akumaId);
      return names === undefined ? event : { ...event, aliases: names };
    }),
  };
}

async function enrichContractHistory(
  history: Extract<ContractHistory, { kind: "contract" | "contract-exact" }>,
  entryIds: ReadonlyMap<string, string> | undefined,
  repoRoot: string,
  id: ContractId,
): Promise<ContractHistory> {
  if ((entryIds === undefined || entryIds.size === 0) && history.kind !== "contract-exact") return history;
  let repoWorld: Awaited<ReturnType<typeof World.prove>> | undefined;
  try {
    repoWorld = await World.prove(repoRoot);
    if (entryIds === undefined || entryIds.size === 0)
      return history.kind === "contract-exact" ? { ...history, world: repoWorld } : history;
    const actions = await listActions(repoWorld, { entityId: id });
    const byRef = historyAttributionByRef(actions);
    const enrich = (event: ContractJournalRow): ContractJournalRow => {
      const ref = entryIds.get(event.id);
      const attribution = ref === undefined ? undefined : byRef.get(ref);
      return attribution === undefined ? event : { ...event, attribution };
    };
    return history.kind === "contract-exact"
      ? { ...history, world: repoWorld, event: enrich(history.event) }
      : { ...history, events: history.events.map((event) => (event.kind === "dispatch" ? event : enrich(event))) };
  } catch (error) {
    const category = errorCategory(error);
    if (category === "aborted") throw error;
    return {
      ...history,
      ...(history.kind === "contract-exact" && repoWorld !== undefined ? { world: repoWorld } : {}),
      attribution: {
        kind: "unavailable",
        category: category === "authority-corruption" ? category : "internal",
        diagnostic: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function historyAttributionByRef(actions: Awaited<ReturnType<typeof listActions>>) {
  const byRef = new Map<string, ContractHistoryAttribution | undefined>();
  for (const { refId, caller, provider, model, effort } of actions) {
    if (refId === undefined || byRef.has(refId)) continue;
    if (caller === undefined && provider === undefined && model === undefined && effort === undefined) {
      byRef.set(refId, undefined);
      continue;
    }
    byRef.set(refId, {
      ...(caller === undefined ? {} : { caller }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    });
  }
  return byRef;
}

function executionSignal(controls: KeiyakuRunOptions) {
  return controls.signal === undefined ? {} : { signal: controls.signal };
}

function observationTimeout(timeout: string): number {
  const duration = parseDuration(timeout);
  if (duration.kind !== "parsed") throw usageError("invalid timeout duration");
  return duration.milliseconds;
}

function contractAttribution(operation: ContractVerb, fact: JournalEntry): RecordActionInput | undefined {
  const witness = { entityId: fact.contract, refId: fact.entry, at: fact.at };
  switch (fact.kind) {
    case "bind":
    case "amend":
    case "deliver":
      return { ...witness, action: fact.kind };
    case "abandoned":
      return { ...witness, action: "abandon" };
    case "attestation":
      return operation === "review" || operation === "verify" ? { ...witness, action: operation } : undefined;
    default:
      return undefined;
  }
}

export class Keiyaku {
  static readonly verbs: typeof verbs = verbs;
  readonly #input: KeiyakuFor;

  private constructor(input: KeiyakuFor) {
    let owner: Owner | undefined;
    let execution: InvocationExecution | undefined;
    const identity = input.identity;
    if (identity !== undefined) {
      try {
        if (typeof identity !== "object" || identity === null || Array.isArray(identity))
          throw new Error("identity must be an object");
        owner = requireOwner(identity.owner);
        if (!owner.trim()) throw new Error("owner must be nonblank");
        if (identity.execution !== undefined) execution = validateInvocationExecution(identity.execution);
      } catch (error) {
        throw usageError(`invalid identity: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.#input = {
      ...input,
      environment: { ...input.environment },
      ...(owner === undefined ? {} : { identity: { owner, ...(execution === undefined ? {} : { execution }) } }),
    };
  }

  get execution(): InvocationExecution {
    return executionAttributionFromEnvironment(this.#input.environment, this.#input.identity?.execution);
  }

  static for(input: KeiyakuFor): Keiyaku {
    if (typeof input?.cwd !== "string" || !isAbsolute(input.cwd)) throw usageError("cwd must be an absolute string");
    if (
      typeof input.environment !== "object" ||
      input.environment === null ||
      Array.isArray(input.environment) ||
      Object.values(input.environment).some((value) => value !== undefined && typeof value !== "string")
    )
      throw usageError("environment must be a string record");
    if (input.home !== undefined && typeof input.home !== "string") throw usageError("home must be a string");
    if (input.repo !== undefined && !isRepoCoordinate(input.repo))
      throw usageError("repo must be a nonblank path string");
    return new Keiyaku(input);
  }

  run<K extends EmptyVerb>(name: K, input?: VerbInput<NoInfer<K>>, run?: VerbRunFor<K>): Promise<VerbOutput<K>>;
  run<K extends VerbName>(name: K, input: VerbInput<NoInfer<K>>, run?: VerbRunFor<K>): Promise<VerbOutput<K>>;
  async run<K extends VerbName>(name: K, input?: VerbInput<K>, run?: VerbRunFor<K>): Promise<VerbOutput<K>> {
    const signal = optionalSignal(run?.signal);
    signal?.throwIfAborted();
    let parsed: ParsedInput<K>;
    try {
      parsed = verbs[name].input.parse(input === undefined ? {} : input) as ParsedInput<K>;
    } catch (error) {
      if (error instanceof ZodError) throw usageError(formatZodError(error, verbs[name].input));
      throw error;
    }
    const observe = run?.observe;
    return this.#execute[name](parsed, {
      ...(signal === undefined ? {} : { signal }),
      ...(observe === undefined ? {} : { observe }),
    });
  }

  readonly #execute: Executions = {
    bind: async ({ terms, forkOf, ...input }) => {
      const prepared = forkOf === undefined ? { document: prepareContractTerms(terms!) } : { forkOf };
      const { scope, composition } = await this.#keis();
      return bindPrepared(scope, { ...prepared, ...input }, composition);
    },
    amend: async ({ selector, ...input }) => amendContract(await this.#contract(selector), input),
    deliver: async ({ selector, dryRun, includeDirty, message, materializeConflict, overwrite }, controls) => {
      const note = optionalNonblank(message, "deliver message");
      const selected = await this.#contract(selector);
      const common = { ...executionSignal(controls), includeDirty: includeDirty ?? false };
      return dryRun === true
        ? previewContract(selected, common, controls.observe)
        : deliverContract(
            selected,
            {
              ...common,
              ...(note === undefined ? {} : { message: note }),
              materializeConflict: materializeConflict ?? false,
              overwrite: overwrite ?? false,
            },
            controls.observe,
          );
    },
    verify: async ({ selector, ...input }, controls) =>
      verifyContract(await this.#contract(selector), { ...input, ...executionSignal(controls) }, controls.observe),
    review: async ({ selector, ...input }, controls) =>
      reviewContract(await this.#contract(selector), { ...input, ...executionSignal(controls) }, controls.observe),
    abandon: async ({ selector, reason }) => abandonContract(await this.#contract(selector), reason),
    show: async ({ selector }) => {
      if (selector?.startsWith("debt/")) return debt.debtShow(this.#input, canonicalDebtId(selector));
      const { cwd, scope } = await this.#keis();
      return readGuidance(
        scope,
        await this.#contractId(scope, cwd, selector === undefined ? undefined : contractId(selector)),
      );
    },
    reconcile: async ({ selector, retryHooks }, controls) => {
      const at = await this.#coordinates(repoUse("reconcile", { selector }));
      if (selector?.startsWith("kei/")) {
        const { scope, composition } = await this.#keis(at);
        return reconcileLocal(scope, derivedHooks(composition), retryHooks ?? false, contractId(selector));
      }
      if (selector !== undefined) {
        if (at.world === null) throw usageError("no Keiyaku world contains the invocation cwd");
        const { akumaId, upgraded } = await reconcileAkumas(at.world, selector, controls.signal);
        return { kind: "akuma", akumaId, ...(upgraded ? { upgradedHearts: 1 } : {}) };
      }

      const world = at.world !== null && (await World.established(at.world)) ? at.world : null;
      const local = at.repo === undefined ? undefined : await this.#keis(at);
      const contracts =
        local === undefined
          ? { kind: "world" as const }
          : await reconcileLocal(local.scope, derivedHooks(local.composition), retryHooks ?? false);
      if (world === null) return contracts;
      try {
        const { kind: _kind, ...hearts } = await reconcileAkumas(world, undefined, controls.signal);
        return { ...contracts, ...hearts };
      } catch (error) {
        if (
          contracts.kind === "world" &&
          ("contracts" in contracts || "orphanWorktreesRemoved" in contracts || "warnings" in contracts)
        )
          throw withOutcomeReceipt(error, contracts, controls.signal);
        throw error;
      }
    },
    spawn: async ({ contract, workdir, ...input }, controls) => {
      const at = await this.#coordinates(repoUse("spawn", { contract }));
      const selected = contract === undefined ? undefined : createKeiHandle(contract, scopeForRepo(at.repo!), {});
      const cwd =
        workdir !== undefined
          ? await canonicalBirthCwd(resolve(at.cwd, workdir), `workdir is not an existing directory: ${workdir}`)
          : selected === undefined
            ? at.cwd
            : undefined;
      const caller = await this.#caller();
      const initiator = deliveryOwner(this.#input.environment, this.#input.identity?.owner);
      const world = await at.establishWorld();
      const configuration = await this.#settings(world);
      return akumaBirths(world).spawn(
        {
          ...input,
          ...(selected === undefined ? {} : { contract: selected }),
          ...executionSignal(controls),
          settings: configuration,
          ...(this.#input.home === undefined ? {} : { home: this.#input.home }),
          ...(caller === undefined ? {} : { caller }),
          ...(initiator === undefined ? {} : { initiator }),
        },
        { path: world, ...(cwd === undefined ? {} : { cwd }) },
        this.execution,
      );
    },
    fork: async ({ selector, ...input }, controls) => {
      const at = await this.#akumaCoordinates();
      const caller = await this.#caller();
      const initiator = deliveryOwner(this.#input.environment, this.#input.identity?.owner);
      controls.signal?.throwIfAborted();
      return akumaBirths(at.world).fork(
        {
          akuma: selector,
          ...input,
          ...executionSignal(controls),
          ...(at.repo === undefined ? {} : { repo: at.repo }),
          ...(caller === undefined ? {} : { caller }),
          ...(initiator === undefined ? {} : { initiator }),
        },
        this.execution,
      );
    },
    tell: (input, controls) => this.#tell(input, executionSignal(controls)),
    surveil: async ({ selector, off }, controls) => {
      const owner = deliveryOwner(this.#input.environment, this.#input.identity?.owner);
      if (owner === undefined) throw usageError("surveillance requires an attributable invocation owner");
      const at = await this.#coordinates("none");
      if (at.world === null) throw usageError("no Keiyaku world contains the invocation cwd");
      return await surveilAkuma(at.world, selector, owner, off === true, controls.signal);
    },
    kill: ({ selector }, controls) => this.#kill(selector, executionSignal(controls)),
    wait: async ({ selectors, duration, ...input }, controls) => {
      const hasContracts = selectors.some((selector) => selector.startsWith("kei/"));
      const contractOnly = selectors.every((selector) => selector.startsWith("kei/"));
      const at = await this.#coordinates(repoUse("wait", { selectors }), contractOnly);
      if (hasContracts && at.repo === undefined) throw usageError("Contract wait requires a repository");
      if (!contractOnly && at.world === null) throw usageError("Akuma wait requires a World");
      return await waitInvocation({
        selectors,
        ...input,
        ...executionSignal(controls),
        ...(at.repo === undefined ? {} : { repo: at.repo }),
        ...(at.world === null ? {} : { world: at.world }),
        ...(duration === undefined ? {} : { timeoutMs: observationTimeout(duration) }),
      });
    },
    history: async ({ selector, item, before, since, limit }) => {
      const page = {
        ...(before === undefined ? {} : { before }),
        ...(since === undefined ? {} : { since }),
        ...(limit === undefined ? {} : { limit }),
      };
      if (selector === undefined || selector.startsWith("kei/")) {
        const at = await this.#coordinates("required");
        if (at.repo === undefined) throw usageError("this command requires a resolved Repo");
        const scope = scopeForRepo(at.repo);
        const id = await this.#contractId(scope, at.cwd, selector === undefined ? undefined : contractId(selector));
        const { history, entryIds } = await readContractHistoryWithEntries(
          scope,
          id,
          item === undefined ? page : { item },
        );
        if (history.kind !== "contract" && history.kind !== "contract-exact") return history;
        const aliased = history.kind === "contract" ? await historyAliases(history, at.world) : history;
        return enrichContractHistory(aliased, entryIds, at.repo.root, id);
      }
      const { world } = await this.#akumaCoordinates("none");
      return historyAkuma(world, selector, item === undefined ? page : { id: item });
    },
    report: async (input, controls) => {
      await this.#coordinates("none");
      let caller;
      try {
        caller = await this.#caller();
      } catch (error) {
        if (isKeiyakuError(error, "invalid-world")) throw usageError(error.message);
        throw error;
      }
      if (caller?.kind !== "akuma")
        throw usageError(
          this.#input.identity === undefined
            ? "report requires explicit KEIYAKU_ACTOR_ID and KEIYAKU_ACTOR_WORLD"
            : "report requires explicit Akuma execution identity",
        );
      return Akumas.of(caller.world).akuma(caller.akumaId).report(input.text, executionSignal(controls));
    },
    whoami: async () => {
      return await whoami(await this.#coordinates("optional"), this.#input.environment, this.#input.identity?.owner);
    },
    settings: async () => {
      const at = await this.#coordinates("none");
      return await this.#settings(at.world);
    },
    nuke: async (input) => {
      const at = await this.#coordinates("none");
      if (at.world === null) throw usageError("no Keiyaku world contains the invocation cwd");
      return nukeWithGit({ world: at.world, ...input });
    },
    kanshi: async () => {
      const at = await this.#coordinates("optional");
      return observeKanshi({ world: at.world, ...(at.repo === undefined ? {} : { repo: at.repo }) });
    },
    status: async ({ selector }, controls) => {
      const at = await this.#coordinates(repoUse("status", { selector }));
      if (selector === undefined || selector.startsWith("kei/")) {
        if (at.repo === undefined) throw usageError("this command requires a resolved Repo");
        const id = await this.#contractId(
          scopeForRepo(at.repo),
          at.cwd,
          selector === undefined ? undefined : contractId(selector),
        );
        const report = await observeKanshi({
          world: at.world,
          repo: at.repo,
          contract: id,
          ...executionSignal(controls),
        });
        if (report.kind === "contract-absent") throw new Error("Contract observation with a Repo cannot be absent");
        return report;
      }
      if (at.world === null) {
        if (selector.startsWith("@")) await resolveAkumaAlias(null, selector);
        throw usageError("no Keiyaku world contains the invocation cwd");
      }
      return statusAkuma(at.world, {
        akuma: selector,
        ...(at.repo === undefined ? {} : { repo: at.repo }),
      });
    },
    region: async (input) => {
      const at = await this.#coordinates("required");
      if (at.repo === undefined) throw usageError("this command requires a resolved Repo");
      const repo = at.repo;
      const selected: KanshiRegionSelection =
        input.shared === true
          ? { kind: "shared" }
          : input.paths !== undefined
            ? { kind: "path", patterns: input.paths }
            : input.selector === undefined
              ? { kind: "declarations" }
              : { kind: "contract", contract: input.selector };
      const result = await readKanshiRegion(repo, selected);
      if (result.kind === "absent") throw new Error("Region observation with a Repo cannot be absent");
      return result;
    },
    ls: async (input) => {
      const { selector } = input;
      const bound = input.limit === undefined ? {} : { limit: input.limit };
      const lifecycle = input.lifecycle === undefined ? {} : { selection: input.lifecycle };
      if (selector === "kei/") {
        const caller = await this.#resolveLsCaller(input.mine, "Contracts");
        const at = await this.#coordinates("required");
        if (caller === undefined) return listKeis(scopeForRepo(at.repo!), { ...bound, ...lifecycle });
        const world = await World.prove(at.repo!.root);
        const ids = new Set(
          (await fleetEntities(world, caller, "contract")).flatMap((id) => {
            const parsed = contractIdSchema.safeParse(id);
            return parsed.success ? [parsed.data] : [];
          }),
        );
        return listKeis(scopeForRepo(at.repo!), { ...bound, ...lifecycle }, ids);
      }
      if (selector === "debt/") {
        const caller = await this.#resolveLsCaller(input.mine, "Debts");
        return debt.debtLs(this.#input, { ...bound, ...lifecycle }, caller);
      }
      if (selector === "names") {
        const at = await this.#coordinates("none");
        return Akumas.akumaNames({
          ...bound,
          ...(at.world === null ? {} : { cwd: at.world }),
          ...(this.#input.home === undefined ? {} : { home: this.#input.home }),
        });
      }
      const akumaName = selector === "aku/" ? undefined : selector.slice(4);
      const at = await this.#akumaCoordinates();
      const caller = await this.#resolveLsCaller(input.mine, "Akumas");
      return listAkumas(at.world, {
        ...bound,
        ...lifecycle,
        ...(akumaName === undefined ? {} : { akumaName }),
        ...(caller === undefined ? {} : { caller }),
        ...(at.repo === undefined ? {} : { repo: at.repo }),
      });
    },
    "debt.add": (input, controls) => debt.debtAdd(this.#input, { ...input, ...executionSignal(controls) }),
    "debt.addDocument": (input, controls) => debt.debtAdd(this.#input, { ...input, ...executionSignal(controls) }),
    "debt.update": (input, controls) => debt.debtUpdate(this.#input, { ...input, ...executionSignal(controls) }),
    "debt.doctor": () => debt.debtDoctor(this.#input),
  };

  bind(input: VerbInput<"bind">, run?: VerbRunFor<"bind">): Promise<BindOutcome> {
    return this.run("bind", input, run);
  }
  amend = this.#verb("amend");
  deliver = this.#verb("deliver", {});
  verify = this.#verb("verify", {});
  review = this.#verb("review");
  abandon = this.#verb("abandon", {});
  show = this.#verb("show", {});
  reconcile = this.#verb("reconcile", {});
  spawn = this.#verb("spawn");
  fork = this.#verb("fork");
  tell = this.#verb("tell");
  surveil = this.#verb("surveil");
  kill = this.#verb("kill");
  wait = this.#verb("wait");
  history = this.#verb("history", {});
  report = this.#verb("report");
  ls = this.#verb("ls");
  debtAdd = this.#verb("debt.add");
  debtAddDocument = this.#verb("debt.addDocument");
  debtUpdate = this.#verb("debt.update");
  debtDoctor = this.#verb("debt.doctor", {});
  kanshi = this.#verb("kanshi", {});
  status = this.#verb("status", {});
  region = this.#verb("region", {});
  whoami = this.#verb("whoami", {});
  settings = this.#verb("settings", {});
  nuke = this.#verb("nuke", {});

  #verb<K extends VerbName>(name: K): (input: VerbInput<K>, run?: VerbRunFor<K>) => Promise<VerbOutput<K>>;
  #verb<K extends VerbName>(
    name: K,
    empty: VerbInput<K>,
  ): (input?: VerbInput<K>, run?: VerbRunFor<K>) => Promise<VerbOutput<K>>;
  #verb<K extends VerbName>(name: K, empty?: VerbInput<K>) {
    return (input: VerbInput<K> = empty!, run?: VerbRunFor<K>): Promise<VerbOutput<K>> => this.run(name, input, run);
  }

  #coordinates(use: RepoUse, contractWait = false) {
    return invocationCoordinates({ ...this.#input, use, contractWait });
  }

  /** One Settings composition for this invocation's World, home override, and cwd. */
  async #settings(cwd: string | null) {
    return await Settings.load({
      ...(cwd === null ? {} : { cwd }),
      ...(this.#input.home === undefined ? {} : { home: this.#input.home }),
    });
  }

  async #keis(at?: InvocationCoordinates) {
    at ??= await this.#coordinates("required");
    if (at.repo === undefined) throw usageError("this command requires a resolved Repo");
    const repo = at.repo;
    const configuration = await this.#settings(repo.root);
    const composition = {
      settings: configuration,
      onAdmittedFacts: async (operation: ContractVerb, facts: readonly JournalEntry[]) => {
        const actions = facts.flatMap((fact) => contractAttribution(operation, fact) ?? []);
        await this.#recordActions(() => World.prove(repo.root), actions);
      },
    };
    return {
      cwd: at.cwd,
      scope: scopeForRepo(repo),
      composition,
    };
  }

  async #contractId(scope: RepositoryScope, cwd: string, selector?: ContractId): Promise<ContractId> {
    if (selector !== undefined) return selector;
    const result = await resolveContractWorktree(scope, cwd);
    if (result.kind === "resolved") return result.id;
    throw usageError(
      result.refusal.kind === "ambiguous-selector"
        ? "ambiguous managed worktree contract selector"
        : "an explicit Contract ID (kei/...) is required outside a managed worktree",
    );
  }

  async #contract(selector: ContractId | undefined) {
    const { cwd, scope, composition } = await this.#keis();
    return { scope, contractId: await this.#contractId(scope, cwd, selector), composition };
  }

  #caller() {
    return akumaCallerFromEnvironment(this.#input.environment, this.#input.identity?.owner);
  }

  async #akumaCoordinates(use: RepoUse = "optional") {
    const at = await this.#coordinates(use);
    if (at.world === null) throw usageError("no Keiyaku world contains the invocation cwd");
    return { ...at, world: at.world };
  }

  async #tell({ selector, wait, ...input }: ParsedInput<"tell">, controls: KeiyakuRunOptions) {
    const { world } = await this.#akumaCoordinates("none");
    const initiator = deliveryOwner(this.#input.environment, this.#input.identity?.owner);
    const record = async (receipt: AkumaTellResult | undefined) => {
      if (receipt?.tellId !== undefined)
        await this.#recordActions(() => world, [{ entityId: receipt.akumaId, action: "tell", refId: receipt.tellId }]);
    };
    const { spawn, reportDiagnostic } = captureAkumaHost();
    const result = await tellAkuma(
      world,
      {
        akuma: selector,
        ...input,
        ...controls,
        ...(initiator === undefined ? {} : { initiator }),
        ...(wait === undefined ? {} : { wait: true, timeoutMs: observationTimeout(wait) }),
      },
      spawn,
      reportDiagnostic,
    ).catch(async (error: unknown) => {
      if (isKeiyakuError(error)) await record(error.tell);
      throw error;
    });
    await record(result);
    return result;
  }

  async #kill(selector: string, controls: KeiyakuRunOptions) {
    const { world } = await this.#akumaCoordinates("none");
    const initiator = deliveryOwner(this.#input.environment, this.#input.identity?.owner);
    const actions: RecordActionInput[] = [];
    try {
      return await killAkuma(
        world,
        {
          akuma: selector,
          ...controls,
          ...(initiator === undefined ? {} : { initiator }),
        },
        (entityId) => actions.push({ entityId, action: "kill" }),
      );
    } finally {
      await this.#recordActions(() => world, actions);
    }
  }

  async #recordActions(world: () => WorldRoot | Promise<WorldRoot>, actions: readonly RecordActionInput[]) {
    if (actions.length === 0) return;
    await attemptAttributionWrite(async () => {
      const provenance = await bestEffortProvenance(this.#input.environment, this.#input.identity);
      await recordActions(
        await world(),
        actions.map((action) => ({ ...action, ...provenance })),
      );
    });
  }

  async #resolveLsCaller(
    mine: boolean | undefined,
    family: "Akumas" | "Contracts" | "Debts",
  ): Promise<AkumaCaller | undefined> {
    if (mine !== true) return undefined;
    let caller: AkumaCaller | undefined;
    try {
      caller = await this.#caller();
    } catch (error) {
      throw usageError(error instanceof Error ? error.message : String(error));
    }
    if (caller === undefined) {
      throw usageError(
        `listing the caller's own ${family} requires a caller identity; set KEIYAKU_ACTOR_ID and KEIYAKU_ACTOR_WORLD or run inside a calling host`,
      );
    }
    return caller;
  }
}
