/** @architectureCompositionRoot */
import { z } from "zod";
import { boundedListLimitSchema, lifecycleSelectionSchema } from "../bounded-list.js";
export { classifyVerb, verbDispositionIsError, type VerbCompletion, type VerbDisposition } from "./keiyaku-classify.js";

import { parseDuration } from "../duration.js";
import { addDebtInputSchema, updateDebtInputSchema } from "../debt/input.js";
import { amendInputSchema } from "./input.js";
import type { AskProgress } from "../akuma/akuma-selection-execution.js";
import type { AkumaReportResult } from "../akuma/akuma-instance.js";
import type { AkumaSurveillanceResult } from "../akuma/akuma-owner.js";
import { akumaIdSchema, parsePublicHistoryId } from "../akuma/identity.js";
import { gateWord } from "../core/facts/types.js";
import { validateAkumaName } from "../identity/normalize.js";
import { contractIdSchema } from "../git/identity.js";
import { akumaNameCatalogSchema, type AkumaNameCatalog } from "../akuma/archetype.js";
import {
  akumaCatalogueSchema,
  akumaObservationSchema,
  akumaAskNormalResultSchema,
  type AkumaAskResult,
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
import { akumaAliasSchema, parseAkumaGlob, parseReadableAkumaAlias, parseSpawnAlias } from "../identity/selector.js";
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
const contractSelector = text.refine(
  (value) =>
    !value.startsWith("@kei/") &&
    completeContract.safeParse(value.startsWith("@") ? `kei/${value.slice(1)}` : value).success,
  "expected a Contract ID or @name",
);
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
const historySelector = text.refine(
  (value) => completeContract.safeParse(value).success || akumaSelector.safeParse(value).success,
  "expected a Contract ID, Akuma ID or alias",
);
const positive = z.number().int().positive();
const duration = text.refine((value) => parseDuration(value).kind === "parsed", {
  message: "expected an integer duration with unit ms, s, m, or h within the safe millisecond range",
});
const contract = {
  contract: contractSelector.exactOptional().describe("ID or @name; defaults to appointed Contract."),
};
const commonBind = {
  target: text
    .nullable()
    .exactOptional()
    .describe("Branch, active Contract, or null; defaults to current or fork target."),
};
const jsonDocument = z.record(z.string(), z.unknown()).readonly();
const historySelectorDescription = "Contract ID (kei/...), Akuma ID or @alias.";
const historyItemDescription =
  'Positive decimal item; Akumas also accept turn/<n>, report/<n> or "answer" (latest answer). Excludes cursors and limit.';
const catalogueSelection = lifecycleSelectionSchema
  .exactOptional()
  .describe("Defaults to active; unavailable for akumaName catalogues.");
const catalogueSelector =
  'Catalogue: "kei/", "debt/", "aku/" (names), "aku/*", or "aku/<name>/*" (instances; normalized name).';
const lsInputSchema = z
  .strictObject({
    selector: text
      .regex(/^(?:kei\/|debt\/|aku\/|aku\/\*|aku\/[^/*]+\/\*)$/u)
      .refine(
        (value) =>
          !value.startsWith("aku/") ||
          !value.endsWith("/*") ||
          value === "aku/*" ||
          valid(validateAkumaName)(value.slice(4, -2)),
        "invalid akumaName",
      )
      .describe(catalogueSelector),
    limit: boundedListLimitSchema.exactOptional(),
    lifecycle: catalogueSelection,
    mine: optBool.describe("Only your Akumas and descendants; instances only."),
  })
  .superRefine(({ selector, lifecycle, mine }, context) => {
    if (lifecycle !== undefined && selector === "aku/")
      context.addIssue({
        code: "custom",
        message: "lifecycle is valid only with a Contract, Debt, or Akuma-instance catalogue",
      });
    if (mine !== undefined && (!selector.startsWith("aku/") || selector === "aku/"))
      context.addIssue({ code: "custom", message: "mine is valid only with an Akuma-instance catalogue" });
  })
  .readonly();
const spawnFields = {
  akumaName: text.refine(valid(validateAkumaName), "invalid akumaName").describe('Name from ls {"selector":"aku/"}.'),
  contract: completeContract.exactOptional().describe("Contract ID to associate."),
  workdir: nonblank.exactOptional().describe("Akuma's working directory (default: cwd; unaffected by contract)."),
  alias: text
    .refine(valid(parseSpawnAlias), "invalid spawn alias")
    .exactOptional()
    .describe("World-local alias; replaces previous binding."),
  bare: optBool.describe("Omit Keiyaku instructions."),
};
const tellFields = {
  akuma: akumaSelector.describe("Akuma ID or @alias."),
  prompt: nonblank.describe("Instruction to admit."),
  interrupt: optBool.describe("Interrupt current work first."),
};
export const verbs = Object.freeze({
  bind: {
    description: "Bind terms or copy a Contract; return its ID and worktree. Runs no checks.",
    input: z
      .strictObject({
        terms: optText.describe(
          "Contract Markdown (# Title, ## Context, ## Objective, ## Design, ## Region, ## Criteria; optional ## Verification). Exclusive with forkOf.",
        ),
        forkOf: completeContract.exactOptional().describe("Contract to copy; excludes terms, debt, after and gates."),
        debt: debtIdSchema.exactOptional().describe("Open Debt ID to hold."),
        ...commonBind,
        after: contractIds.exactOptional().describe("Prerequisite Contract IDs (kei/...)."),
        gates: gates.exactOptional().describe("Override default acceptance gates; [] disables gates."),
      })
      .refine(
        ({ terms, forkOf }) => (terms !== undefined) !== (forkOf !== undefined),
        "exactly one of terms or forkOf is required",
      )
      .refine(
        ({ forkOf, debt, after, gates }) =>
          forkOf === undefined || (debt === undefined && after === undefined && gates === undefined),
        "forkOf cannot be combined with debt, after, or gates",
      )
      .readonly(),
    normal: bindNormalOutcomeSchema,
    effect: "write",
  },
  amend: {
    description: "Edit Contract terms, target, prerequisites or gates; return changes.",
    input: amendInputSchema
      .extend({
        edits: amendInputSchema.shape.edits.describe("Section edits using headings such as ## Replace: Objective."),
        after: contractIds.exactOptional().describe("Replacement prerequisites; [] clears."),
        gates: gates.exactOptional().describe("Replacement gates; [] clears."),
        target: amendInputSchema.shape.target.describe("Branch or active Contract; omission retains target."),
      })
      .extend(contract)
      .readonly(),
    effect: "write",
  },
  arc: {
    description: "Open a Contract chapter without changing terms.",
    input: z
      .strictObject({
        ...contract,
        body: text.describe("Markdown chapter with # Title."),
      })
      .readonly(),
    effect: "write",
  },
  deliver: {
    description:
      "Submit a candidate or preview with dryRun. Placement uses existing evidence; runs no checks or review.",
    input: z
      .strictObject({
        ...contract,
        dryRun: optBool.describe("Preview candidate and evidence."),
        includeDirty: optBool.describe("Capture uncommitted changes."),
        message: optText.describe("Commit/integration message; submission only."),
        materializeConflict: optBool.describe("Materialize conflicts; submission only."),
        overwrite: optBool.describe("Allow replacing an earlier candidate; submission only."),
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
      "Run verification checks, record under the verified gate, and possibly place delivery. A failed check is a verdict, not an error.",
    input: z
      .strictObject({
        ...contract,
        index: positive.exactOptional().describe("One-based check position; omit for all."),
        includeDirty: optBool.describe("Capture uncommitted changes."),
      })
      .readonly(),
    normal: verifyNormalOutcomeSchema,
    effect: "write",
  },
  review: {
    description: "Review candidate diff; unchanged content survives rebase. Satisfied review may place delivery.",
    input: z
      .strictObject({
        ...contract,
        verdict: z.enum(["satisfied", "unsatisfied"]),
        summary: nonblank.describe("Review rationale and findings."),
      })
      .readonly(),
    effect: "write",
  },
  abandon: {
    description: "Abandon a Contract and reclaim its worktree.",
    input: z
      .strictObject({
        ...contract,
        note: optText.describe("Abandonment reason."),
      })
      .readonly(),
    effect: "destroy",
  },
  show: {
    description: "Read complete Contract guidance or Debt detail, including prerequisites.",
    input: z
      .strictObject({
        selector: text
          .superRefine((selector, context) => {
            if (debtIdSchema.safeParse(selector).success || contractSelector.safeParse(selector).success) return;
            context.addIssue({
              code: "custom",
              message: selector.startsWith("@kei/")
                ? `redundant short contract selector: ${selector}`
                : "show requires one Contract selector or one Debt ID",
            });
          })
          .describe("Contract ID, @name or Debt ID."),
      })
      .readonly(),
    effect: "read",
  },
  reconcile: {
    description: "Reconcile interrupted Git, worktree and hook effects for one Contract or all; safe to repeat.",
    input: z
      .strictObject({
        contract: contractSelector.exactOptional().describe("Contract ID or @name; omit for all."),
        retryHooks: optBool.describe("Retry failed worktree hooks."),
      })
      .readonly(),
    effect: "write",
  },
  spawn: {
    description:
      "Birth an Akuma, optionally submitting input. Return birth evidence, not an answer; failures may retain effects.",
    input: z
      .strictObject({
        ...spawnFields,
        prompt: nonblank.exactOptional().describe("Omit to birth idle."),
      })
      .readonly(),
    normal: spawnNormalResultSchema,
    effect: "write",
  },
  fork: {
    description: "Fork an idle Akuma from an answered turn, if supported.",
    input: z
      .strictObject({
        akuma: akumaSelector.describe("Source Akuma ID or @alias."),
        at: text
          .refine((value) => parsePublicHistoryId(value) !== null, "expected turn/<positive safe integer>")
          .describe("Answered turn coordinate (turn/<n>)."),
        bare: optBool.describe("Omit instructions; bare parents remain bare."),
      })
      .readonly(),
    normal: forkNormalResultSchema,
    effect: "write",
  },
  tell: {
    description: "Admit an Akuma input; optionally observe it within a bound.",
    input: z
      .strictObject({
        ...tellFields,
        wait: duration.exactOptional().describe("Bound (e.g. 30s); omit for admission only."),
      })
      .readonly(),
    effect: "write",
  },
  ask: {
    description: "Ask with a JSON Schema and observe parsed JSON; the answer is not validated against the schema.",
    input: z
      .strictObject({
        akuma: akumaSelector.describe("Akuma ID or @alias."),
        prompt: nonblank.describe("Question or instruction."),
        timeout: duration.exactOptional().describe("Bound (e.g. 30s); omitted means no deadline."),
        schema: jsonDocument.describe("Answer JSON Schema."),
        interrupt: optBool.describe("Interrupt current work first."),
      })
      .readonly(),
    normal: akumaAskNormalResultSchema,
    effect: "write",
  },
  surveil: {
    description: "Add or remove your surveillance of one Akuma.",
    input: z
      .strictObject({
        akuma: z.union([akumaIdSchema, akumaAliasSchema]).describe("Akuma ID or @alias."),
        off: optBool.describe("Remove surveillance."),
      })
      .readonly(),
    effect: "write",
  },
  kill: {
    description: "Stop selected Akumas; return each stop. History and admitted inputs remain.",
    input: z
      .strictObject({
        selector: akumaSetSelector.describe("Akuma ID, @alias or glob."),
      })
      .readonly(),
    effect: "destroy",
  },
  wait: {
    description: "Observe Contract changes or Akuma completion; reports also wake. Never stops work.",
    input: z
      .strictObject({
        selectors: z
          .array(setSelector)
          .min(1)
          .readonly()
          .describe("Contract IDs (kei/...) or Akuma IDs, @aliases or globs."),
        completion: z.enum(["any", "all"]).exactOptional().describe("Defaults to any; reports can wake either mode."),
        for: duration
          .exactOptional()
          .describe("Observation bound (e.g. 30s); 0ms snapshots once; omitted waits indefinitely."),
      })
      .readonly(),
    normal: invocationWaitNormalResultSchema,
    effect: "read",
  },
  history: {
    description: "Read a bounded Contract or Akuma timeline, or one complete retained item.",
    input: z
      .strictObject({
        selector: historySelector.describe(historySelectorDescription),
        item: z
          .union([historyInputSchemas[0].shape.id, z.literal("answer")])
          .exactOptional()
          .describe(historyItemDescription),
        before: historyPageSchemas[0].shape.before,
        since: historyPageSchemas[1].shape.since.exactOptional(),
        limit: historyPageSchemas[0].shape.limit,
      })
      .refine(
        ({ item, before, since, limit }) =>
          item === undefined || (before === undefined && since === undefined && limit === undefined),
        "item cannot be combined with before, since, or limit",
      )
      .refine(
        ({ before, since }) => before === undefined || since === undefined,
        "before and since are mutually exclusive",
      )
      .refine(
        ({ selector, item }) =>
          item === undefined || !selector.startsWith("kei/") || canonicalDecimalSchema.safeParse(item).success,
        "Contract item requires a canonical positive safe decimal address",
      )
      .readonly(),
    effect: "read",
  },
  report: {
    description: "Record current Akuma progress; confirmation does not imply receipt.",
    input: z
      .strictObject({
        text: nonblank.describe("Markdown or plain-text progress."),
      })
      .readonly(),
    effect: "write",
  },
  whoami: {
    description: "Observe caller identity, contextual Contract and Akuma details; not authentication.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
  settings: {
    description: "Observe resolved Settings.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
  nuke: {
    description: "Reset the selected World with explicit confirmation.",
    input: z.strictObject({ confirm: optText }).readonly(),
    effect: "destroy",
  },
  kanshi: {
    description: "Observe the board of active Contracts, Debts and Akumas.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
  status: {
    description: "Read one Contract or Akuma status and canonical identity.",
    input: z
      .strictObject({
        selector: z
          .union([completeContract, akumaIdSchema, akumaAliasSchema])
          .describe("Contract ID, Akuma ID, @name or @alias; ambiguous names refused."),
      })
      .readonly(),
    normal: z.union([contractNormalStatusSchema, akumaObservationSchema]),
    effect: "read",
  },
  ls: {
    description: "List one Contract, Debt, Akuma instance or akumaName catalogue.",
    input: lsInputSchema,
    normal: z.union([contractCatalogueSchema, akumaCatalogueSchema, akumaNameCatalogSchema, debtListSchema]),
    effect: "read",
  },
  region: {
    description: "Observe active Contract Regions and advisory overlaps.",
    input: z
      .strictObject({
        contract: contractSelector.exactOptional().describe("Contract ID or @name; excludes paths."),
        paths: z
          .array(text)
          .min(1)
          .readonly()
          .refine((paths): paths is readonly [string, ...string[]] => paths.length > 0)
          .exactOptional()
          .describe("Repo-relative paths or globs; excludes contract."),
      })
      .refine(
        (input) => !(input.contract !== undefined && input.paths !== undefined),
        "contract and paths are mutually exclusive",
      )
      .readonly(),
    effect: "read",
  },
  "debt.add": {
    description: "Record open work with optional detail and prerequisites; return its Debt ID.",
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
    description: "Update Debt fields; omitted fields remain unchanged, empty content clears.",
    input: updateDebtInputSchema.safeExtend({ debt: debtIdSchema.describe("Debt ID.") }).readonly(),
    effect: "write",
  },
  "debt.doctor": {
    description: "Diagnose Debt authority and prerequisites.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
} as const satisfies Record<string, VerbEntry>);

export type VerbOutputs = Readonly<{
  bind: BindOutcome;
  amend: AmendOutcome;
  arc: ArcOutcome;
  deliver: DeliverOutcome | DeliveryPreviewOutcome;
  verify: VerifyOutcome;
  review: ReviewOutcome;
  abandon: AbandonOutcome;
  show: Guidance | DebtShowResult | DebtAbsent;
  reconcile: ReconcileCompletion | RepoReconcileReport;
  spawn: SpawnResult;
  fork: ForkResult;
  tell: AkumaTellResult;
  ask: AkumaAskResult;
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
export type VerbName = keyof typeof verbs;
export type VerbInput<K extends VerbName> = z.input<(typeof verbs)[K]["input"]>;
export type VerbOutput<K extends VerbName> = VerbOutputs[K];
export type VerbProgress<K extends VerbName> = [K] extends ["deliver" | "verify" | "review"]
  ? ExecutionObservation
  : [K] extends ["ask"]
    ? AskProgress
    : never;
export type VerbRunFor<K extends VerbName> = VerbRun<VerbProgress<K>>;
