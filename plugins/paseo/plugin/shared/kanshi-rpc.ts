import { defineRpc, defineSubscription, type SubscriptionEvent } from "@getpaseo/plugin";
import { z } from "zod";

export const kanshiCountsInputSchema = z.object({
  cwd: z.string().min(1),
});

export const kanshiCountsOutputSchema = z.object({
  present: z.boolean(),
  contracts: z.number().int().nonnegative(),
  runningAkumas: z.number().int().nonnegative(),
  debts: z.number().int().nonnegative(),
  // Preserve the numeric RPC fields for existing callers. Only available
  // fields carry counts, including witnessed zeroes.
  unavailable: z.array(z.enum(["contracts", "runningAkumas", "debts"])).optional(),
  issue: z.string().optional(),
});

export type KanshiCountsData = z.infer<typeof kanshiCountsOutputSchema>;

export const kanshiGateSchema = z.object({
  box: z.enum(["x", " ", "!", "~", "?"]),
  label: z.string(),
  detail: z.string().optional(),
});

export const kanshiContractAkumaSchema = z.object({
  label: z.string(),
  life: z.string().optional(),
});

const kanshiContractNeedSchema = z.object({
  id: z.string(),
  state: z.enum(["active", "abandoned", "missing", "unknown"]),
});

export const kanshiContractRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  mark: z.string(),
  delivered: z.boolean(),
  diffStat: z.object({ insertions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() }).optional(),
  activityAge: z.string().optional(),
  gates: z.array(kanshiGateSchema),
  akumas: z.array(kanshiContractAkumaSchema),
  needs: z.array(kanshiContractNeedSchema),
});

export const kanshiAkumaRowSchema = z.object({
  id: z.string(),
  primary: z.string(),
  otherAliases: z.array(z.string()),
  life: z.string(),
  mark: z.string(),
  facts: z.array(z.string()),
  pendingCount: z.number().int().nonnegative(),
  preview: z.string().optional(),
  previewIsCommand: z.boolean().optional(),
  awaitingApproval: z.array(z.string()).optional(),
  contract: z.string().optional(),
  watching: z.string().optional(),
  parent: z.string().optional(),
  mirrorAgentId: z.string().optional(),
  warnings: z.array(z.string()),
});

export const kanshiDebtRowSchema = z.object({
  id: z.string(),
  priority: z.number().int().min(0).max(9),
  title: z.string(),
  disposition: z.enum(["ready", "blocked"]),
  mark: z.string(),
  contract: z.string().optional(),
});

const sectionStatusSchema = z.enum(["ok", "absent", "unavailable"]);

export const kanshiContractsSectionSchema = z.object({
  status: sectionStatusSchema,
  total: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative().optional(),
  dispatchPartial: z.number().int().nonnegative().optional(),
  diagnostic: z.string().optional(),
  warnings: z.array(z.string()),
  rows: z.array(kanshiContractRowSchema),
});

export const kanshiAkumasSectionSchema = z.object({
  status: sectionStatusSchema,
  total: z.number().int().nonnegative().optional(),
  skipped: z.number().int().nonnegative().optional(),
  more: z.boolean().optional(),
  diagnostic: z.string().optional(),
  warnings: z.array(z.string()),
  rows: z.array(kanshiAkumaRowSchema),
});

export const kanshiDebtsSectionSchema = z.object({
  status: sectionStatusSchema,
  total: z.number().int().nonnegative().optional(),
  skipped: z.number().int().nonnegative().optional(),
  more: z.boolean().optional(),
  diagnostic: z.string().optional(),
  warnings: z.array(z.string()),
  rows: z.array(kanshiDebtRowSchema),
});

export const kanshiBoardOutputSchema = z.object({
  present: z.boolean(),
  observedAt: z.string(),
  contracts: kanshiContractsSectionSchema,
  akumas: kanshiAkumasSectionSchema,
  debts: kanshiDebtsSectionSchema,
});

export type KanshiGateData = z.infer<typeof kanshiGateSchema>;
export type KanshiContractNeedData = z.infer<typeof kanshiContractNeedSchema>;
export type KanshiContractRowData = z.infer<typeof kanshiContractRowSchema>;
export type KanshiAkumaRowData = z.infer<typeof kanshiAkumaRowSchema>;
export type KanshiDebtRowData = z.infer<typeof kanshiDebtRowSchema>;
export type KanshiBoardData = z.infer<typeof kanshiBoardOutputSchema>;

export const kanshiCountsRpc = defineRpc({
  name: "keiyaku.kanshi.counts",
  input: kanshiCountsInputSchema,
  output: kanshiCountsOutputSchema,
});

export const kanshiCountsSubscription = defineSubscription({
  name: "keiyaku.kanshi.counts.watch",
  input: kanshiCountsInputSchema,
  event: z.union([kanshiCountsOutputSchema, z.object({ error: z.string() })]),
});
export type CountsEvent = SubscriptionEvent<typeof kanshiCountsSubscription>;

export const kanshiBoardRpc = defineRpc({
  name: "keiyaku.kanshi.board",
  input: kanshiCountsInputSchema,
  output: kanshiBoardOutputSchema,
});
