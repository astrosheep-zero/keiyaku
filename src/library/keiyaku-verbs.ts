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
const historySelector = text.refine(
  (value) => completeContract.safeParse(value).success || akumaSelector.safeParse(value).success,
  "expected a Contract ID, Akuma ID or alias",
);
const positive = z.number().int().positive();
const duration = text.refine((value) => parseDuration(value).kind === "parsed", {
  message: "expected an integer duration with unit ms, s, m, or h within the safe millisecond range",
});
const contract = {
  contract: contractSelector
    .exactOptional()
    .describe("Contract ID or @name; omit to select the appointed Contract in cwd."),
};
const commonBind = {
  target: text
    .nullable()
    .exactOptional()
    .describe("Existing branch, active kei/... or null; omit for current branch or fork source target."),
};
const jsonDocument = z.record(z.string(), z.unknown()).readonly();
const historySelectorDescription = "Single subject: kei/... for a Contract, or aku/<name>/<hex> / @alias for an Akuma.";
const historyItemDescription =
  'Positive safe decimal item address; Akumas also accept turn/<n>, report/<n> or "answer" (latest answered Turn). Incompatible with before, since or limit.';
const catalogueSelection = lifecycleSelectionSchema
  .exactOptional()
  .describe('"active" (default), "settled" or "all"; not valid for akumaName catalogues.');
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
    mine: optBool.describe("Only Akumas you started, directly or through your Akumas; valid only for instances."),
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
  akumaName: text
    .refine(valid(validateAkumaName), "invalid akumaName")
    .describe('Normalized name (up to 64 UTF-8 bytes); list with ls {"selector":"aku/"}.'),
  contract: completeContract
    .exactOptional()
    .describe("Complete Contract ID (kei/...) to associate; does not set workdir."),
  workdir: nonblank.exactOptional().describe("Execution directory, relative to cwd; defaults to cwd."),
  alias: text
    .refine(valid(parseSpawnAlias), "invalid spawn alias")
    .exactOptional()
    .describe("World-local alias, with or without @; replaces any previous binding."),
  bare: optBool.describe("Omit Keiyaku-specific instructions for this Akuma's lifetime."),
};
const tellFields = {
  akuma: akumaSelector.describe("Akuma ID or @alias."),
  prompt: nonblank.describe("Nonblank text instruction to admit."),
  interrupt: optBool.describe("Interrupt current work first."),
};
export const verbs = Object.freeze({
  bind: {
    description:
      "Bind a Contract from complete terms or an existing Contract; return its identity and worktree. Runs no checks.",
    input: z
      .strictObject({
        terms: optText.describe(
          "Contract Markdown: # Title, ## Context, ## Objective, ## Design, ## Region, ## Criteria; optional ## Verification. Incompatible with forkOf.",
        ),
        forkOf: completeContract
          .exactOptional()
          .describe("Complete Contract ID (kei/...) to copy; incompatible with terms, debt, after, and gates."),
        debt: debtIdSchema
          .exactOptional()
          .describe("Open Debt ID (debt/<slug>-<hex>) to associate as this Contract's held Debt."),
        ...commonBind,
        after: contractIds.exactOptional().describe("Prerequisite Contract IDs (kei/...)."),
        gates: gates
          .exactOptional()
          .describe(
            'Acceptance gate names overriding default gates (for example ["reviewed", "verified"], or [] for ungated placement).',
          ),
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
    description:
      "Edit Contract terms, target, prerequisites or gates; return changes, or unchanged when no fields are supplied.",
    input: amendInputSchema
      .extend({
        edits: amendInputSchema.shape.edits.describe("Section edits using headings such as ## Replace: Objective."),
        after: contractIds
          .exactOptional()
          .describe("Replacement prerequisite Contract IDs (kei/...); pass [] to clear prerequisites."),
        gates: gates.exactOptional().describe("Replacement acceptance gate names; pass [] to clear all gates."),
        target: amendInputSchema.shape.target.describe(
          "Explicit existing branch or active Contract destination; omission retains the current target.",
        ),
      })
      .extend(contract)
      .readonly(),
    effect: "write",
  },
  arc: {
    description: "Open a new Contract chapter and return its number; the terms remain unchanged.",
    input: z
      .strictObject({
        ...contract,
        body: text.describe("Chapter Markdown: a # Title and optional narrative."),
      })
      .readonly(),
    effect: "write",
  },
  deliver: {
    description:
      "Submit a candidate; place when prerequisites and gates pass, otherwise retain delivery. Preview with dryRun. Runs no checks or review.",
    input: z
      .strictObject({
        ...contract,
        dryRun: optBool.describe("Preview candidate, gate evidence and target without submission."),
        includeDirty: optBool.describe("Capture uncommitted worktree changes without staging them."),
        showDiff: optBool.describe("Include the patch; requires dryRun: true."),
        message: optText.describe("Commit/integration message; submission only."),
        materializeConflict: optBool.describe("Materialize integration conflicts in the worktree; submission only."),
        overwrite: optBool.describe("Allow replacing an earlier candidate; submission only."),
      })
      .refine(
        ({ dryRun, message, materializeConflict, overwrite }) =>
          dryRun !== true || (message === undefined && materializeConflict === undefined && overwrite === undefined),
        "dryRun cannot be combined with message, materializeConflict, or overwrite",
      )
      .refine(({ dryRun, showDiff }) => dryRun === true || showDiff === undefined, "showDiff requires dryRun: true")
      .readonly(),
    effect: "write",
  },
  verify: {
    description:
      "Run verification checks; record evidence under the verified gate and may place a delivered Contract. Unchanged candidate content survives clean target reintegration by default; strict mode requires exact integration and explicit retargeting invalidates evidence. A failed check is a verdict, not a tool error.",
    input: z
      .strictObject({
        ...contract,
        index: positive.exactOptional().describe("One-based verification fence position; omit to run all."),
        includeDirty: optBool.describe("Capture uncommitted worktree changes without staging them."),
      })
      .readonly(),
    normal: verifyNormalOutcomeSchema,
    effect: "write",
  },
  review: {
    description:
      "Record review on the candidate diff, before or after delivery; unchanged content survives pure rebase. Satisfied review may place delivered work.",
    input: z
      .strictObject({
        ...contract,
        verdict: z
          .enum(["satisfied", "unsatisfied"])
          .describe('Review judgment for the candidate: "satisfied" or "unsatisfied".'),
        summary: nonblank.describe("Nonblank review rationale and findings."),
      })
      .readonly(),
    effect: "write",
  },
  abandon: {
    description: "Abandon an active Contract and reclaim its worktree; its work will not land.",
    input: z
      .strictObject({
        ...contract,
        note: optText.describe("Optional reason recorded on the abandonment entry."),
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
          .describe("One explicit kei/... or @name for Contract guidance, or one debt/... ID."),
      })
      .readonly(),
    effect: "read",
  },
  reconcile: {
    description: "Reconcile interrupted Git, worktree and hook effects for one Contract or all; safe to repeat.",
    input: z
      .strictObject({
        contract: contractSelector
          .exactOptional()
          .describe("Contract ID or @name; omit to reconcile all Contracts in the repo."),
        retryHooks: optBool.describe("Re-run failed worktree lifecycle hooks during reconciliation."),
      })
      .readonly(),
    effect: "write",
  },
  spawn: {
    description:
      "Birth an Akuma, optionally submitting its first input. Returns birth and submission evidence, not an answer; failure may retain confirmed effects.",
    input: z
      .strictObject({
        ...spawnFields,
        prompt: nonblank.exactOptional().describe("Opening instruction; omit to birth idle."),
      })
      .readonly(),
    normal: spawnNormalResultSchema,
    effect: "write",
  },
  fork: {
    description: "Birth an idle copy of an Akuma at an answered turn, when its provider supports forking.",
    input: z
      .strictObject({
        akuma: akumaSelector.describe("Source Akuma ID or @alias."),
        at: text
          .refine((value) => parsePublicHistoryId(value) !== null, "expected turn/<positive safe integer>")
          .describe("Answered turn coordinate (turn/<n>)."),
        bare: optBool.describe("Omit Keiyaku instructions; a bare parent remains bare."),
      })
      .readonly(),
    normal: forkNormalResultSchema,
    effect: "write",
  },
  tell: {
    description: "Admit an Akuma input and return its identity; optionally observe that input within a bound.",
    input: z
      .strictObject({
        ...tellFields,
        wait: duration.exactOptional().describe("Observation bound such as 30s; omit for admission only."),
      })
      .readonly(),
    effect: "write",
  },
  ask: {
    description:
      "Submit a prompt with a JSON Schema and observe its parsed JSON answer. Non-JSON fails; the answer is not validated against the schema.",
    input: z
      .strictObject({
        akuma: akumaSelector.describe("Akuma ID or @alias."),
        prompt: nonblank.describe("Nonblank question or instruction to admit."),
        timeout: duration
          .exactOptional()
          .describe("Observation bound such as 30s; omit for no deadline. Never stops work."),
        schema: jsonDocument.describe("JSON Schema object for the answer."),
        interrupt: optBool.describe("Interrupt current work first."),
      })
      .readonly(),
    normal: akumaAskNormalResultSchema,
    effect: "write",
  },
  surveil: {
    description: "Add or remove the invoking identity's surveillance of one Akuma; return whether it changed.",
    input: z
      .strictObject({
        akuma: z.union([akumaIdSchema, akumaAliasSchema]).describe("One born Akuma (aku/<name>/<hex> or @alias)."),
        off: optBool.describe("Remove your surveillance rather than add it."),
      })
      .readonly(),
    effect: "write",
  },
  kill: {
    description:
      "Stop selected Akuma executions and return each member's stop evidence; history and admitted inputs remain.",
    input: z
      .strictObject({
        selector: setSelector.describe(
          'Akuma ID, @alias, Contract ID (its dispatched Akumas), or glob "aku/<name-pattern>/<hex-pattern>".',
        ),
      })
      .readonly(),
    effect: "destroy",
  },
  wait: {
    description:
      "Observe Contract changes or closure and Akuma completion, waking also on a new progress report or the optional bound. Never stops work.",
    input: z
      .strictObject({
        selectors: z
          .array(setSelector)
          .min(1)
          .readonly()
          .describe(
            'Contract IDs (kei/...) and Akuma selectors (aku/<name>/<hex>, @alias, or "aku/<name-pattern>/<hex-pattern>"), in caller order. A Contract selects its journal, not dispatched Akumas.',
          ),
        completion: z
          .enum(["any", "all"])
          .exactOptional()
          .describe('Completion requires "any" member (default) or "all" members; a new report can wake either mode.'),
        for: duration
          .exactOptional()
          .describe("Observation bound such as 30s, or 0ms for one initial snapshot. Omit to wait without a bound."),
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
    description: "Record a progress note from the current Akuma execution; confirmation does not imply receipt.",
    input: z
      .strictObject({
        text: nonblank.describe("Nonblank Markdown or plain-text progress note."),
      })
      .readonly(),
    effect: "write",
  },
  whoami: {
    description: "Observe the invoking identity, contextual Contract and available Akuma details; not authentication.",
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
    description: "Observe the composite board of active Contracts, Debts and Akumas.",
    input: z.strictObject({}).readonly(),
    effect: "read",
  },
  status: {
    description: "Read one Contract or Akuma status and canonical identity.",
    input: z
      .strictObject({
        selector: z
          .union([completeContract, akumaIdSchema, akumaAliasSchema])
          .describe(
            "One complete Contract ID (kei/...), Akuma ID (aku/<name>/<hex>), or @name (Contract shorthand or World-local Akuma alias). Ambiguous names, globs and categories are refused.",
          ),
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
    description: "Observe active Contract Regions and overlaps; advisory, not locks or conflict prediction.",
    input: z
      .strictObject({
        contract: contractSelector.exactOptional().describe("Contract ID or @name; mutually exclusive with paths."),
        paths: z
          .array(text)
          .min(1)
          .readonly()
          .refine((paths): paths is readonly [string, ...string[]] => paths.length > 0)
          .exactOptional()
          .describe("Nonempty repo-relative paths or globs; incompatible with contract."),
      })
      .refine(
        (input) => !(input.contract !== undefined && input.paths !== undefined),
        "contract and paths are mutually exclusive",
      )
      .readonly(),
    effect: "read",
  },
  "debt.add": {
    description: "Record open work with optional detail, priority and prerequisites; return its Debt ID.",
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
      "Update Debt fields or disposition; omitted fields remain unchanged and empty body, note or needs clears them.",
    input: updateDebtInputSchema
      .safeExtend({ debt: debtIdSchema.describe("Target Debt ID (debt/<slug>-<hex>).") })
      .readonly(),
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
