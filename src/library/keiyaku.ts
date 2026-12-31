/** @architectureCompositionRoot */
import {
  arcDocumentError,
  invocationCoordinates,
  repoUse,
  usageError,
  type InvocationCoordinates,
  type RepoUse,
} from "./keiyaku-coordinates.js";
import { isKeiyakuError, errorCategory, formatZodError } from "../errors.js";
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
  type VerbProgress,
} from "./keiyaku-verbs.js";
import { canonicalBirthCwd } from "../akuma/call-input.js";
import { Kanshi, type KanshiRegionSelection } from "../kanshi/index.js";
import { Akumas, aliasesAt, forkAkumaAt, spawnAkumaAt, type AkumaTellResult } from "./akumas.js";
import { resolveAkumaAlias } from "./address.js";
import { waitInvocation } from "./keiyaku-wait.js";
import { deliveryOwner } from "./keiyaku-attribution.js";
import { killAkuma, surveilAkuma } from "./selection.js";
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
import { withOutcomeReceipt, type ContractVerb } from "./outcome.js";
import { Keis, keisAt, listKeis } from "./contract-composition.js";
export type { InvocationExecution } from "./keiyaku-identity.js";
import { bindKei, prepareContractTerms } from "./contract-creation.js";
import { captureLocalContractComposition } from "./contract-settings.js";
import { createKeiHandle } from "./kei.js";
import { scopeForRepo } from "./repo.js";
import type { BindOutcome } from "./contract-outcomes.js";
import { validateArcMarkdown } from "./input.js";
import { nukeKeiyaku } from "./nuke.js";
import type { AkumaCaller } from "../akuma/caller.js";
import * as debt from "./keiyaku-debt.js";
import { attemptAttributionWrite, recordActions, fleetEntities, type RecordActionInput } from "../attribution/index.js";

export type KeiyakuFor = Readonly<{
  cwd: string;
  environment: Readonly<Record<string, string | undefined>>;
  home?: string;
  repo?: string;
  identity?: Readonly<{ owner: Owner; execution?: InvocationExecution }>;
}>;

type ParsedInput<K extends VerbName> = z.output<(typeof verbs)[K]["input"]>;
type EmptyVerb = { [K in VerbName]: {} extends VerbInput<K> ? K : never }[VerbName];

type ExecutionControls<K extends VerbName> = KeiyakuRunOptions &
  Readonly<{ observe?: (event: VerbProgress<K>) => void }>;
type Executions = {
  [K in VerbName]: (input: ParsedInput<K>, controls: ExecutionControls<K>) => Promise<VerbOutput<K>>;
};

function executionSignal(controls: KeiyakuRunOptions) {
  return controls.signal === undefined ? {} : { signal: controls.signal };
}

function mutationProgress<K extends "deliver" | "verify" | "review">(controls: ExecutionControls<K>) {
  return controls.observe === undefined ? undefined : { observe: controls.observe };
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
    case "arc":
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
    if (input.repo !== undefined && (typeof input.repo !== "string" || !input.repo.trim()))
      throw usageError("repo must be a nonblank string");
    return new Keiyaku(input);
  }

  run<K extends EmptyVerb>(name: K, input?: VerbInput<NoInfer<K>>, run?: VerbRunFor<K>): Promise<VerbOutput<K>>;
  run<K extends VerbName>(name: K, input: VerbInput<NoInfer<K>>, run?: VerbRunFor<K>): Promise<VerbOutput<K>>;
  async run<K extends VerbName>(name: K, input?: VerbInput<K>, run?: VerbRunFor<K>): Promise<VerbOutput<K>> {
    run?.signal?.throwIfAborted();
    let parsed: ParsedInput<K>;
    try {
      parsed = verbs[name].input.parse(input === undefined ? {} : input) as ParsedInput<K>;
    } catch (error) {
      if (error instanceof ZodError) throw usageError(formatZodError(error));
      throw error;
    }
    if (this.#input.repo !== undefined && repoUse(name, parsed) === "none")
      throw usageError(`repo has no consumer for ${name}`);
    const observe = run?.observe;
    const notify = (event: VerbProgress<K>): void => {
      try {
        const result = observe?.(event);
        if (result !== undefined) void Promise.resolve(result).catch(() => undefined);
      } catch {
        /* Observation cannot affect execution. */
      }
    };
    return this.#execute[name](parsed, {
      ...executionSignal(run ?? {}),
      ...(observe === undefined ? {} : { observe: notify }),
    });
  }

  readonly #execute: Executions = {
    bind: async ({ terms, forkOf, debt, target, after, gates }) => {
      const document = forkOf === undefined ? prepareContractTerms(terms!) : undefined;
      const { library, scope, composition } = await this.#keis();
      const common = {
        ...(target === undefined ? {} : { target }),
        ...(debt === undefined ? {} : { debt }),
        ...(after === undefined ? {} : { after }),
        ...(gates === undefined ? {} : { gates }),
      };
      if (forkOf !== undefined) return await library.bind({ forkOf, ...common });
      return await bindKei(scope, { terms: terms!, ...common }, createKeiHandle, composition, document);
    },
    amend: async ({ selector, ...input }) => {
      const { cwd, library } = await this.#keis();
      const id = await this.#resolve(library, selector, cwd);
      return await library.kei(id).amend(input);
    },
    arc: async ({ selector, ...input }) => {
      const selected = await this.#selected(selector);
      try {
        validateArcMarkdown(input.body);
      } catch (error) {
        if (errorCategory(error) === "invalid-input") throw arcDocumentError(selected.id, error as Error);
        throw error;
      }
      return await selected.contract.arc(input);
    },
    deliver: async ({ selector, dryRun, includeDirty, message, materializeConflict, overwrite }, controls) => {
      const selected = (await this.#selected(selector)).contract;
      const common = {
        ...executionSignal(controls),
        ...(includeDirty === undefined ? {} : { includeDirty }),
      };
      return dryRun === true
        ? await selected.previewDelivery(common, mutationProgress(controls))
        : await selected.deliver(
            {
              ...common,
              ...(message === undefined ? {} : { message }),
              ...(materializeConflict === undefined ? {} : { materializeConflict }),
              ...(overwrite === undefined ? {} : { overwrite }),
            },
            mutationProgress(controls),
          );
    },
    verify: async ({ selector, ...input }, controls) => {
      return await (
        await this.#selected(selector)
      ).contract.verify({ ...input, ...executionSignal(controls) }, mutationProgress(controls));
    },
    review: async ({ selector, ...input }, controls) => {
      const selected = await this.#selected(selector);
      return await selected.contract.review({ ...input, ...executionSignal(controls) }, mutationProgress(controls));
    },
    abandon: async ({ selector, ...input }) => {
      const selected = await this.#selected(selector);
      return await selected.contract.abandon(input);
    },
    show: async ({ selector }) => {
      if (selector?.startsWith("debt/")) return debt.debtShow(this.#input, selector);
      return await (await this.#selected(selector)).contract.guidance();
    },
    reconcile: async ({ selector, ...input }, controls) => {
      const at = await this.#coordinates(repoUse("reconcile", { selector }));
      if (selector?.startsWith("kei/")) {
        const { library } = await this.#keis(at);
        return await library.reconcile({ ...input, contract: selector });
      }
      if (selector !== undefined) {
        if (at.world === null) throw usageError("no Keiyaku world contains the invocation cwd");
        const { akumaId, upgraded } = await Akumas.of(at.world).reconcile({
          akuma: selector,
          ...executionSignal(controls),
        });
        return { kind: "akuma", akumaId, ...(upgraded ? { upgradedHearts: 1 } : {}) };
      }

      const world = at.world !== null && (await World.established(at.world)) ? at.world : null;
      const contracts =
        at.repo === undefined ? { kind: "world" as const } : await (await this.#keis(at)).library.reconcile(input);
      if (world === null) return contracts;
      try {
        const { kind: _kind, ...hearts } = await Akumas.of(world).reconcile(executionSignal(controls));
        return { ...contracts, ...hearts };
      } catch (error) {
        if (contracts.kind === "world" && "contracts" in contracts)
          throw withOutcomeReceipt(error, contracts, controls.signal);
        throw error;
      }
    },
    spawn: async ({ prompt, contract, workdir, alias, ...input }, controls) => {
      const at = await this.#coordinates(repoUse("spawn", { contract }));
      const selected = contract === undefined ? undefined : Keis.of(at.repo!).kei(contract);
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
      return await spawnAkumaAt(
        {
          ...input,
          ...(prompt === undefined ? {} : { prompt }),
          ...(alias === undefined ? {} : { alias }),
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
      return await forkAkumaAt(
        at.world,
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
        const library = Keis.of(at.repo);
        const id = selector === undefined ? await this.#resolve(library, undefined, at.cwd) : contractId(selector);
        const result = await library.kei(id).history(item === undefined ? page : { item });
        if (result.kind !== "contract" || at.world === null || !result.events.some((ev) => ev.kind === "dispatch")) {
          return result;
        }
        const aliases = await aliasesAt(at.world);
        if (aliases.kind !== "present" || aliases.value.length === 0) return result;
        const byAkuma = new Map<string, string[]>();
        for (const binding of aliases.value) {
          const list = byAkuma.get(binding.akumaId);
          if (list === undefined) byAkuma.set(binding.akumaId, [binding.alias]);
          else list.push(binding.alias);
        }
        return {
          ...result,
          events: result.events.map((event) => {
            if (event.kind !== "dispatch") return event;
            const names = byAkuma.get(event.akumaId);
            return names === undefined ? event : { ...event, aliases: names };
          }),
        };
      }
      const { world } = await this.#akumaCoordinates("none");
      return await Akumas.of(world).history({
        akuma: selector,
        ...(item === undefined ? page : item === "answer" ? { last: true } : { id: item }),
      });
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
      return await nukeKeiyaku({ world: at.world, ...input });
    },
    kanshi: async () => {
      const at = await this.#coordinates("optional");
      return Kanshi.of({ world: at.world, ...(at.repo === undefined ? {} : { repo: at.repo }) }).board();
    },
    status: async ({ selector }, controls) => {
      const at = await this.#coordinates(repoUse("status", { selector }));
      if (selector === undefined || selector.startsWith("kei/")) {
        if (at.repo === undefined) throw usageError("this command requires a resolved Repo");
        const id =
          selector === undefined ? await this.#resolve(Keis.of(at.repo), undefined, at.cwd) : contractId(selector);
        const report = await Kanshi.of({ world: at.world, repo: at.repo }).contract(id, executionSignal(controls));
        if (report.kind === "contract-absent") throw new Error("Contract observation with a Repo cannot be absent");
        return report;
      }
      const id = selector.startsWith("@") ? await resolveAkumaAlias(at.world, selector) : selector;
      if (at.world === null) throw usageError("no Keiyaku world contains the invocation cwd");
      return Akumas.of(at.world).status({
        akuma: id,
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
              : { kind: "contract", contract: await this.#resolve(Keis.of(repo), input.selector, at.cwd) };
      const result = await Kanshi.of({ world: at.world, repo }).region(selected);
      if (result.kind === "absent") throw new Error("Region observation with a Repo cannot be absent");
      return result;
    },
    ls: async (input) => {
      const selector = input.selector ?? "aku/*/*";
      const bound = input.limit === undefined ? {} : { limit: input.limit };
      const lifecycle = input.lifecycle === undefined ? {} : { selection: input.lifecycle };
      if (selector === "kei/") {
        const caller = await this.#resolveLsCaller(input.mine, "Contracts");
        const at = await this.#coordinates("required");
        if (caller === undefined) return Keis.of(at.repo!).list({ ...bound, ...lifecycle });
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
      if (selector === "aku/") {
        const at = await this.#coordinates("none");
        return Akumas.akumaNames({
          ...bound,
          ...(at.world === null ? {} : { cwd: at.world }),
          ...(this.#input.home === undefined ? {} : { home: this.#input.home }),
        });
      }
      const name = selector.split("/")[1]!;
      const akumaName = name === "*" ? undefined : name;
      const at = await this.#akumaCoordinates();
      const caller = await this.#resolveLsCaller(input.mine, "Akumas");
      return Akumas.of(at.world).list({
        ...bound,
        ...lifecycle,
        ...(akumaName === undefined ? {} : { akumaName }),
        ...(caller === undefined ? {} : { caller }),
        ...(at.repo === undefined ? {} : { repo: at.repo }),
      });
    },
    "debt.add": (input, controls) => debt.debtAdd(this.#input, { ...input, ...executionSignal(controls) }, false),
    "debt.addDocument": (input, controls) =>
      debt.debtAdd(this.#input, { ...input, ...executionSignal(controls) }, true),
    "debt.update": (input, controls) => debt.debtUpdate(this.#input, { ...input, ...executionSignal(controls) }),
    "debt.doctor": () => debt.debtDoctor(this.#input),
  };

  bind(input: VerbInput<"bind">, run?: VerbRunFor<"bind">): Promise<BindOutcome> {
    // Generic output describes the wire form; the same execution retains the native handle.
    return this.run("bind", input, run);
  }
  amend = this.#verb("amend", {});
  arc = this.#verb("arc");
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
  ls = this.#verb("ls", {});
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
      ...captureLocalContractComposition({ settings: configuration }),
      onAdmittedFacts: async (operation: ContractVerb, facts: readonly JournalEntry[]) => {
        const actions = facts.flatMap((fact) => contractAttribution(operation, fact) ?? []);
        await this.#recordActions(() => World.prove(repo.root), actions);
      },
    };
    return {
      cwd: at.cwd,
      library: keisAt(repo, composition),
      scope: scopeForRepo(repo),
      composition,
    };
  }

  async #resolve(library: Keis, selector: string | undefined, cwd: string): Promise<ContractId> {
    const result = await library.resolve({ ...(selector === undefined ? {} : { selector }), cwd });
    if (result.kind === "resolved") return result.id;
    const refusal = result.refusal;
    switch (refusal.kind) {
      case "invalid-selector":
        throw usageError(refusal.diagnostic);
      case "ambiguous-selector":
        throw usageError("ambiguous managed worktree contract selector");
      case "no-contextual-match":
        throw usageError("an explicit Contract ID (kei/...) is required outside a managed worktree");
    }
  }

  async #selected(selector: string | undefined) {
    const { cwd, library } = await this.#keis();
    const id = await this.#resolve(library, selector, cwd);
    return { id, contract: library.kei(id) };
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
    const result = await Akumas.of(world)
      .tell({
        akuma: selector,
        ...input,
        ...controls,
        ...(initiator === undefined ? {} : { initiator }),
        ...(wait === undefined ? {} : { wait: true, timeoutMs: observationTimeout(wait) }),
      })
      .catch(async (error: unknown) => {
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
        {
          path: world,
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
