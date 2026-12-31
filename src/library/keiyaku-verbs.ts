/** @architectureCompositionRoot */
import { z } from "zod";
import { boundedListLimitSchema, lifecycleSelectionSchema } from "../bounded-list.js";
export { classifyVerb, verbDispositionIsError, type VerbCompletion, type VerbDisposition } from "./keiyaku-classify.js";

import { parseDuration } from "../duration.js";
import { addDebtInputSchema, updateDebtInputSchema } from "../debt/input.js";
import { amendInputSchema } from "./input.js";
import type { AkumaReportResult } from "../akuma/akuma-instance.js";
import type { AkumaSurveillanceResult } from "../akuma/akuma-owner.js";
import { akumaIdSchema, parsePublicHistoryId, type AkumaId } from "../akuma/identity.js";
import type { HeartReconcileSummary } from "../akuma/akuma.js";
import { gateWord } from "../core/facts/types.js";
import { validateAkumaName } from "../identity/normalize.js";
import { contractIdSchema } from "../git/identity.js";
import { akumaNameCatalogSchema, type AkumaNameCatalog } from "../akuma/archetype.js";
import {
  akumaCatalogueSchema,
  akumaObservationSchema,
  type AkumaKillResult,
  type AkumaObservation,
  type AkumaTellResult,
} from "../akuma/selection-observation.js";
import {
  contractNormalStatusSchema,
  type ContractStatus,
  type KanshiReport,
  type RegionResult,
} from "../kanshi/report.js";
import type { Settings } from "../settings.js";
import { contractCatalogueSchema, type ContractCatalogue } from "../protocol/read/status.js";
import type { ExecutionObservation } from "../protocol/execution-observation.js";
import {
  spawnNormalResultSchema,
  forkNormalResultSchema,
  type ForkResult,
  type SpawnResult,
} from "./akuma-creation.js";
import {
  bindNormalOutcomeSchema,
  verifyNormalOutcomeSchema,
  type AbandonOutcome,
  type AmendOutcome,
  type ArcOutcome,
  type BindOutcome,
  type DeliverOutcome,
  type DeliveryPreviewOutcome,
  type ReviewOutcome,
  type VerifyOutcome,
} from "./contract-outcomes.js";
import type { ContractHistory } from "./contract-types.js";
import { canonicalDecimalSchema, historyPageSchemas } from "../history.js";
import { invocationWaitNormalResultSchema } from "./keiyaku-wait.js";
import type { InvocationWaitResult } from "./keiyaku-wait.js";
import {
  akumaAliasSchema,
  normalizeCatalogueSelector,
  parseAkumaGlob,
  parseReadableAkumaAlias,
  parseSpawnAlias,
} from "../identity/selector.js";
import type { ReconcileCompletion, RepoReconcileReport } from "./reconcile.js";
import type { AkumaHistoryResult } from "./selection.js";
import { historyInputSchemas } from "../akuma/akuma-owner.js";
import type { WhoamiFacts } from "./keiyaku-identity.js";
import type { NukeResult } from "./nuke.js";
import {
  debtListSchema,
  debtMutationNormalResultSchema,
  type DebtAbsent,
  type DebtCatalogue,
  type DebtDoctorReport,
  type DebtMutationResult,
  type DebtShowResult,
  type DebtUpdateResult,
} from "../debt/index.js";
import { debtIdSchema } from "../debt/identity.js";
import type { Guidance } from "./kei.js";

export type VerbEntry = Readonly<{
  description: string;
  input: z.ZodType;
  normal?: z.ZodType;
  effect: "read" | "write" | "destroy";
}>;
export type KeiyakuRunOptions = Readonly<{ signal?: AbortSignal }>;
export type VerbRun<E = never> = KeiyakuRunOptions & Readonly<{ observe?: (event: E) => void | PromiseLike<void> }>;

const text = z.string();
const nonblank = text.regex(/\S/u, "Must not be blank");
const optText = text.exactOptional();
const optBool = z.boolean().exactOptional();
const exactSelector = (value: string) => !/[*?\[\]]/u.test(value);
const completeContract = contractIdSchema.refine(exactSelector, "expected a complete Contract ID, not a glob");
const contractIds = z.array(completeContract).readonly();
const gates = z.array(text.refine(gateWord, "invalid gate name")).readonly();
const valid =
  (parse: (value: string) => unknown) =>
  (value: string): boolean => {
    try {
      parse(value);
      return true;
    } catch {
      return false;
    }
  };

const akumaSelector = text.refine(
  (value) => (value.startsWith("@") ? valid(parseReadableAkumaAlias)(value) : akumaIdSchema.safeParse(value).success),
  "expected an Akuma ID or alias",
);
const setSelector = text.refine(
  (value) =>
    completeContract.safeParse(value).success || akumaSelector.safeParse(value).success || valid(parseAkumaGlob)(value),
  "expected a Contract ID, Akuma ID, alias or glob",
);
const akumaSetSelector = text.refine(
  (value) => akumaSelector.safeParse(value).success || valid(parseAkumaGlob)(value),
  "expected an Akuma ID, alias or glob",
);
const addressedSelector = text.refine(
  (value) => completeContract.safeParse(value).success || akumaSelector.safeParse(value).success,
  "expected a Contract ID, Akuma ID or alias",
);
const positive = z.number().int().positive();
const duration = text.refine((value) => parseDuration(value).kind === "parsed", {
  message: "expected an integer duration with unit ms, s, m, or h within the safe millisecond range",
});
const workingContract = {
  selector: completeContract.exactOptional().describe("kei/...; omit for current worktree."),
};
const oneAkumaDescription = "aku/... or @alias (single, no globs).";
const commonBind = {
  target: text
    .nullable()
    .exactOptional()
    .describe(
      "Branch, active kei/... (child starts from parent committed HEAD; warns if dirty; lands back into parent worktree), or null (none); defaults to current branch (or source's target on forkOf).",
    ),
};
const historySelectorDescription = "kei/..., aku/..., or @alias; omit inside an appointed Contract worktree.";
const historyItemDescription = 'Seq, turn/<n>, report/<n>, or "answer" (Akuma); excludes paging.';
const catalogueSelection = lifecycleSelectionSchema
  .exactOptional()
  .describe('Default active plus unresolved Akuma faults; not for "aku/".');
const catalogueSelector =
  '"kei/", "debt/", "aku/" (available names), "aku/*/*", or "aku/<name>/*"; omit with mine: true.';

const lsInputSchema = z
  .strictObject({
    selector: text
      .transform(normalizeCatalogueSelector)
      .refine((value) => /^(?:kei\/|debt\/|aku\/|aku\/[^/]+\/\*)$/u.test(value), "invalid catalogue selector")
      .refine(
        (value) => !value.endsWith("/*") || value === "aku/*/*" || valid(validateAkumaName)(value.slice(4, -2)),
        "invalid akumaName",
      )
      .exactOptional()
      .describe(catalogueSelector),
    limit: boundedListLimitSchema.exactOptional(),
    lifecycle: catalogueSelection,
    mine: optBool.describe("Your Akumas, Contracts, and Debts including descendants (defaults selector to aku/*/*)."),
  })
  .superRefine(({ selector, lifecycle, mine }, context) => {
    const resolved = selector ?? (mine === true ? "aku/*/*" : undefined);
    if (resolved === undefined) {
      context.addIssue({ code: "custom", message: "ls requires a selector (or mine: true)" });
      return;
    }
    if (lifecycle !== undefined && resolved === "aku/")
      context.addIssue({
        code: "custom",
        message: "lifecycle is valid only with a Contract, Debt, or Akuma-instance catalogue",
      });
    if (mine !== undefined && resolved === "aku/")
      context.addIssue({
        code: "custom",
        message: "mine is valid only with a Contract, Debt, or Akuma-instance catalogue",
      });
  })
  .readonly();
const spawnFields = {
  akumaName: text.refine(valid(validateAkumaName), "invalid akumaName").describe("From ls aku/."),
  contract: completeContract.exactOptional().describe("kei/... to associate (defaults workdir to its worktree)."),
  workdir: nonblank.exactOptional().describe("Working dir (default: contract worktree if contract is set, else cwd)."),
  alias: text
    .refine(valid(parseSpawnAlias), "invalid spawn alias")
    .exactOptional()
    .describe("@alias or name; replaces existing."),
  bare: optBool.describe("Omit Keiyaku instructions."),
};
export const verbs = Object.freeze({
  bind: {
    description: "Bind a new Contract or fork an existing one; return its ID and worktree. Runs no checks.",
    input: z
      .strictObject({
        terms: optText.describe(
          "Contract Markdown (# Title, ## Intent, ## Design, ## Region; optional ## Verification). Exclusive with forkOf.",
        ),
        forkOf: completeContract
          .exactOptional()
          .describe("Copy Contract terms (and default target/gates/after); exclusive with terms."),
        debt: debtIdSchema.exactOptional().describe("Hold an open Debt under this Contract."),
        ...commonBind,
        after: contractIds
          .exactOptional()
          .describe(
            "Parallel peer landing order only (cuts worktree immediately from target without copying prerequisite code; use debt needs for unstarted prerequisites). Ready dependents auto-land when prerequisites accept.",
          ),
        gates: gates.exactOptional().describe("Override gates; [] disables."),
      })
      .refine(
        ({ terms, forkOf }) => (terms !== undefined) !== (forkOf !== undefined),
        "exactly one of terms or forkOf is required",
      )
      .readonly(),
    normal: bindNormalOutcomeSchema,
    effect: "write",
  },
  amend: {
    description:
      "Edit Contract terms via exact old/new string replacements, or change target, prerequisites, or gates; retargeting stales verify while unchanged diff keeps review.",
    input: amendInputSchema
      .extend({
        edits: amendInputSchema.shape.edits.describe(
          "Exact substring replacements [{ old, new }] against persisted Contract document bytes (inspect current text with show).",
        ),
        after: contractIds
          .exactOptional()
          .describe(
            "Replace placement-order prerequisites ([] clears); does not change worktree base. Ready dependents auto-land when prerequisites accept.",
          ),
        gates: gates.exactOptional().describe("Replace gates; [] clears."),
        target: amendInputSchema.shape.target.describe(
          "Branch, active kei/... (child lands into parent worktree), or null (clear to targetless); omit keeps current.",
        ),
      })
      .extend(workingContract)
      .readonly(),
    effect: "write",
  },
  arc: {
    description:
      "Open the next Arc (story chapter) to stage a Contract's execution step by step without changing its terms.",
    input: z
      .strictObject({
        ...workingContract,
        body: text.describe("Markdown (# Phase Title + instructions for this stage)."),
      })
      .readonly(),
    effect: "write",
  },
  deliver: {
    description:
      "Submit work for a Contract, or preview with dryRun (excludes message/materializeConflict/overwrite). By default, clean merges happen automatically when target moves (no rebase needed); landing runs no checks or review.",
    input: z
      .strictObject({
        ...workingContract,
        dryRun: optBool,
        includeDirty: optBool.describe("Capture uncommitted changes."),
        message: optText,
        materializeConflict: optBool.describe("Write merge conflicts into worktree."),
        overwrite: optBool.describe("Force replace an unchanged pending submission."),
      })
      .refine(
        ({ dryRun, message, materializeConflict, overwrite }) =>
          dryRun !== true || (message === undefined && materializeConflict === undefined && overwrite === undefined),
        "dryRun cannot be combined with message, materializeConflict, or overwrite",
      )
      .readonly(),
    effect: "write",
  },
  verify: {
    description:
      "Run verification checks on your work merged with target; when the verified gate is enabled, record results (staying valid across clean target moves by default) and land if ready. A failed check is a verdict, not an error.",
    input: z
      .strictObject({
        ...workingContract,
        index: positive.exactOptional().describe("1-based check; omit for all."),
        includeDirty: optBool.describe("Capture uncommitted changes."),
      })
      .readonly(),
    normal: verifyNormalOutcomeSchema,
    effect: "write",
  },
  review: {
    description:
      "Review the Contract's diff; stays valid when target moves if the diff is unchanged. Satisfied review may land onto target.",
    input: z
      .strictObject({
        ...workingContract,
        verdict: z.enum(["satisfied", "unsatisfied"]),
        summary: nonblank,
      })
      .readonly(),
    effect: "write",
  },
  abandon: {
    description: "Abandon a Contract and reclaim its worktree.",
    input: z
      .strictObject({
        ...workingContract,
        note: optText,
      })
      .readonly(),
    effect: "destroy",
  },
  show: {
    description: "Read full Contract document or Debt detail, including prerequisites.",
    input: z
      .strictObject({
        selector: text
          .superRefine((selector, context) => {
            if (debtIdSchema.safeParse(selector).success || completeContract.safeParse(selector).success) return;
            context.addIssue({
              code: "custom",
              message: "show requires one Contract ID or one Debt ID",
            });
          })
          .exactOptional()
          .describe("kei/... or debt/...; omit inside an appointed Contract worktree."),
      })
      .readonly(),
    effect: "read",
  },
  reconcile: {
    description: "Repair Contract workspace effects or upgrade supported Akuma Hearts; safe to repeat.",
    input: z
      .strictObject({
        selector: addressedSelector
          .exactOptional()
          .describe("kei/..., aku/..., or @alias (no globs); omit for the World."),
        retryHooks: optBool.describe("Retry Contract setup hooks; not valid for an addressed Akuma."),
      })
      .refine(
        ({ selector, retryHooks }) => retryHooks !== true || selector === undefined || selector.startsWith("kei/"),
        {
          path: ["retryHooks"],
          message: "retryHooks is only valid for Contract reconciliation",
        },
      )
      .readonly(),
    effect: "write",
  },
  spawn: {
    description:
      "Spawn an Akuma and subscribe to its notifications. Returns its ID, not an answer; errors may still leave it spawned.",
    input: z
      .strictObject({
        ...spawnFields,
        prompt: nonblank.exactOptional().describe("First prompt; omit to spawn idle."),
      })
      .readonly(),
    normal: spawnNormalResultSchema,
    effect: "write",
  },
  fork: {
    description:
      "Fork an idle Akuma from an answered turn (default latest), if supported, and subscribe to the new Akuma.",
    input: z
      .strictObject({
        selector: akumaSelector.describe("Source aku/... or @alias (single, no globs)."),
        at: text
          .refine((value) => parsePublicHistoryId(value) !== null, "expected turn/<positive safe integer>")
          .exactOptional()
          .describe("Answered turn (turn/<n>); omit to fork from the latest answered turn."),
        alias: spawnFields.alias,
        prompt: nonblank.exactOptional().describe("Optional first prompt for the forked Akuma."),
        bare: optBool.describe("Omit instructions; bare stays bare."),
      })
      .readonly(),
    normal: forkNormalResultSchema,
    effect: "write",
  },
  tell: {
    description:
      "Send a prompt and subscribe to future notifications, even after unsubscribing. Optionally wait for its turn.",
    input: z
      .strictObject({
        selector: akumaSelector.describe(oneAkumaDescription),
        prompt: nonblank,
        interrupt: optBool,
        wait: duration.exactOptional().describe("Timeout (e.g. 30s); omit to queue without waiting."),
      })
      .readonly(),
    effect: "write",
  },
  surveil: {
    description: "Subscribe to any born Akuma across turns, or set off to true to unsurveil (unsubscribe).",
    input: z
      .strictObject({
        selector: z.union([akumaIdSchema, akumaAliasSchema]).describe(oneAkumaDescription),
        off: optBool.describe("Stop notifications until your next tell or surveil."),
      })
      .readonly(),
    effect: "write",
  },
  kill: {
    description: "Kill selected Akumas; history and queued prompts remain.",
    input: z
      .strictObject({
        selector: akumaSetSelector.describe("aku/..., @alias, or glob (aku/*/*, aku/<name>/*)."),
      })
      .readonly(),
    effect: "destroy",
  },
  wait: {
    description: "Wait for Contract changes or Akuma turns to finish. Never stops work.",
    input: z
      .strictObject({
        selectors: z
          .array(setSelector)
          .min(1)
          .readonly()
          .describe("kei/..., aku/..., @alias, or Akuma globs (aku/*/*)."),
        completion: z.enum(["any", "all"]).exactOptional().describe("Default any; reports wake either."),
        duration: duration.exactOptional().describe("Timeout (e.g. 30s); 0ms snapshots; omit waits indefinitely."),
      })
      .readonly(),
    normal: invocationWaitNormalResultSchema,
    effect: "read",
  },
  history: {
    description: "Read recent Contract or Akuma history, or one full entry by ID.",
    input: z
      .strictObject({
        selector: addressedSelector.exactOptional().describe(historySelectorDescription),
        item: z
          .union([historyInputSchemas[0].shape.id, z.literal("answer")])
          .exactOptional()
          .describe(historyItemDescription),
        before: historyPageSchemas[0].shape.before,
        since: historyPageSchemas[1].shape.since.exactOptional(),
        limit: historyPageSchemas[0].shape.limit,
        full: z
          .boolean()
          .exactOptional()
          .describe("Show full historical document for an exact Contract amend instead of a diff."),
      })
      .refine(
        ({ item, before, since, limit }) =>
          item === undefined || (before === undefined && since === undefined && limit === undefined),
        "item cannot be combined with before, since, or limit",
      )
      .refine(({ full, item }) => full !== true || item !== undefined, "full requires an exact item")
      .refine(({ full, item }) => full !== true || item !== "answer", "full cannot be combined with answer")
      .refine(
        ({ before, since }) => before === undefined || since === undefined,
        "before and since are mutually exclusive",
      )
      .refine(
        ({ selector, item }) =>
          item === undefined ||
          (selector !== undefined && !selector.startsWith("kei/")) ||
          canonicalDecimalSchema.safeParse(item).success,
        "Contract item requires a canonical positive safe decimal address",
      )
      .readonly(),
    effect: "read",
  },
  report: {
    description: "Log Akuma progress to history (wakes waiting callers; does not confirm it was read).",
    input: z
      .strictObject({
        text: nonblank,
      })
      .readonly(),
    effect: "write",
  },
  whoami: {
    description: "Show caller identity and current Contract/Akuma context.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
  settings: {
    description: "Show effective Settings.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
  nuke: {
    description: "Reset the selected World with explicit confirmation.",
    input: z.strictObject({ confirm: optText }).readonly(),
    effect: "destroy",
  },
  kanshi: {
    description: "Watch the Kanshi board of active Contracts, Debts, and Akumas.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
  status: {
    description: "Show one Contract or Akuma status and full ID.",
    input: z
      .strictObject({
        selector: z
          .union([completeContract, akumaIdSchema, akumaAliasSchema])
          .exactOptional()
          .describe("kei/..., aku/..., or @alias; omit inside an appointed Contract worktree."),
      })
      .readonly(),
    normal: z.union([contractNormalStatusSchema, akumaObservationSchema]),
    effect: "read",
  },
  ls: {
    description: "List Contracts, Debts, Akuma instances, or available Akuma names.",
    input: lsInputSchema,
    normal: z.union([contractCatalogueSchema, akumaCatalogueSchema, akumaNameCatalogSchema, debtListSchema]),
    effect: "read",
  },
  region: {
    description: "Check active Contract write paths (Regions), overlaps, or declarations shared across Contracts.",
    input: z
      .strictObject({
        selector: completeContract
          .exactOptional()
          .describe(
            "kei/...; exclusive with paths and shared: true. Omit selector, paths, and shared for declarations.",
          ),
        paths: z
          .array(text)
          .min(1)
          .readonly()
          .refine((paths): paths is readonly [string, ...string[]] => paths.length > 0)
          .exactOptional()
          .describe(
            "Repo-relative paths/globs (*, ?, trailing / or /** segment; no {}, [], !); exclusive with selector and shared: true.",
          ),
        shared: z
          .boolean()
          .exactOptional()
          .describe(
            "Select patterns shared across Contracts; false or omitted does not select it. Exclusive with selector and paths.",
          ),
      })
      .refine(
        ({ selector, paths }) => selector === undefined || paths === undefined,
        "selector and paths are mutually exclusive",
      )
      .refine(
        ({ selector, paths, shared }) => shared !== true || (selector === undefined && paths === undefined),
        "shared cannot combine with selector or paths",
      )
      .readonly(),
    effect: "read",
  },
  "debt.add": {
    description: "Create an open Debt with optional detail and prerequisites; return its ID.",
    input: addDebtInputSchema.readonly(),
    normal: debtMutationNormalResultSchema,
    effect: "write",
  },
  "debt.addDocument": {
    description: "Create a Debt from Markdown.",
    input: z.strictObject({ markdown: text }).readonly(),
    effect: "write",
  },
  "debt.update": {
    description:
      "Update a Debt's fields, apply exact old/new body edits, or change state; omitted fields stay unchanged, empty string clears.",
    input: updateDebtInputSchema.safeExtend({ debt: debtIdSchema }).readonly(),
    effect: "write",
  },
  "debt.doctor": {
    description: "Diagnose Debt authority and prerequisites.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
} as const satisfies Record<VerbName, VerbEntry>);

export type VerbOutputs = Readonly<{
  bind: BindOutcome;
  amend: AmendOutcome;
  arc: ArcOutcome;
  deliver: DeliverOutcome | DeliveryPreviewOutcome;
  verify: VerifyOutcome;
  review: ReviewOutcome;
  abandon: AbandonOutcome;
  show: Guidance | DebtShowResult | DebtAbsent;
  reconcile:
    | ReconcileCompletion
    | (RepoReconcileReport & HeartReconcileSummary)
    | Readonly<{ kind: "akuma"; akumaId: AkumaId; upgradedHearts?: 1 }>;
  spawn: SpawnResult;
  fork: ForkResult;
  tell: AkumaTellResult;
  surveil: AkumaSurveillanceResult;
  kill: AkumaKillResult;
  wait: InvocationWaitResult;
  history: ContractHistory | AkumaHistoryResult;
  report: AkumaReportResult;
  whoami: WhoamiFacts;
  settings: Settings;
  nuke: NukeResult;
  kanshi: KanshiReport;
  status: ContractStatus | AkumaObservation;
  ls: ContractCatalogue | z.output<typeof akumaCatalogueSchema> | AkumaNameCatalog | DebtCatalogue;
  region: RegionResult;
  "debt.add": DebtMutationResult;
  "debt.addDocument": DebtMutationResult;
  "debt.update": DebtUpdateResult;
  "debt.doctor": DebtDoctorReport | DebtAbsent;
}>;
export type VerbName = keyof VerbOutputs;
export type VerbInput<K extends VerbName> = z.input<(typeof verbs)[K]["input"]>;
export type VerbOutput<K extends VerbName> = VerbOutputs[K];
export type VerbProgress<K extends VerbName> = [K] extends ["deliver" | "verify" | "review"]
  ? ExecutionObservation
  : never;
export type VerbRunFor<K extends VerbName> = VerbRun<VerbProgress<K>>;
