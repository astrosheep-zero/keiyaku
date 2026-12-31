import { z } from "zod";
import {
  extractToolEnvelope,
  stripToolPrefix,
} from "@astrosheep/paseo-ui/envelope";
import { extractCommandHeadline, extractCommandInvocations } from "@astrosheep/paseo-ui/shell-command";

export const KEIYAKU_TOOL_KIND = "keiyaku-tool";
export const KEIYAKU_TOOL_VERSION = 1;

export const keiyakuArchetypeSchema = z.enum(["dispatch", "gate", "observe", "debt"]);
export type KeiyakuArchetype = z.infer<typeof keiyakuArchetypeSchema>;

export const keiyakuToneSchema = z.enum(["accent", "success", "warning", "danger", "muted"]);
export type KeiyakuTone = z.infer<typeof keiyakuToneSchema>;

export const keiyakuStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);
export type KeiyakuStatus = z.infer<typeof keiyakuStatusSchema>;

export const keiyakuBadgeSchema = z.object({ label: z.string(), tone: keiyakuToneSchema });
export type KeiyakuBadge = z.infer<typeof keiyakuBadgeSchema>;

export const keiyakuRowSchema = z.object({
  id: z.string().nullable(),
  label: z.string(),
  state: z.string().nullable(),
  tone: keiyakuToneSchema.nullable(),
  detail: z.string().nullable(),
  markdown: z.string().nullable(),
  activity: z.array(z.string()),
});
export type KeiyakuRow = z.infer<typeof keiyakuRowSchema>;

export const keiyakuBodyKindSchema = z.enum(["receipt", "document", "answer", "output"]);
export type KeiyakuBodyKind = z.infer<typeof keiyakuBodyKindSchema>;

export const keiyakuToolCardSchema = z.object({
  verb: z.string(),
  toolName: z.string(),
  archetype: keiyakuArchetypeSchema,
  status: keiyakuStatusSchema,
  phase: z.enum(["streaming", "complete"]),
  title: z.string(),
  target: z.string().nullable(),
  copyId: z.string().nullable(),
  subtitle: z.string().nullable(),
  summary: z.string().nullable(),
  prompt: z.string().nullable(),
  body: z.string().nullable(),
  bodyKind: keiyakuBodyKindSchema,
  error: z.string().nullable(),
  badges: z.array(keiyakuBadgeSchema),
  rows: z.array(keiyakuRowSchema),
});
export type KeiyakuToolCardData = z.infer<typeof keiyakuToolCardSchema>;

export interface TimelineToolCallLike {
  readonly type: "tool_call";
  readonly callId: string;
  readonly name: string;
  readonly status: "running" | "completed" | "failed" | "canceled";
  readonly error: unknown;
  readonly metadata?: unknown;
  readonly detail: {
    readonly type: string;
    readonly input?: unknown;
    readonly output?: unknown;
    readonly command?: unknown;
    readonly exitCode?: unknown;
  };
}

const families = {
  bind: "gate", amend: "gate", arc: "gate", deliver: "gate", verify: "gate", review: "gate", abandon: "gate", reconcile: "gate",
  spawn: "dispatch", fork: "dispatch", tell: "dispatch", kill: "dispatch", report: "dispatch",
  surveil: "observe", wait: "observe", kanshi: "observe", status: "observe", ls: "observe", show: "observe",
  history: "observe", region: "observe", whoami: "observe",
  "debt.add": "debt", "debt.update": "debt",
} satisfies Record<string, KeiyakuArchetype>;
type Verb = keyof typeof families;
const ID_PATTERN = /^(?:kei|aku|debt)\/[A-Za-z0-9._/-]+$/u;

/** Normalize Pi (`keiyaku_spawn`), Claude (`mcp__keiyaku__spawn`), Antigravity (`keiyaku_tools.spawn`), or Codex (`keiyaku.spawn`) names. */
export function normalizeKeiyakuToolName(rawName: string): Verb | null {
  return keiyakuVerb(stripToolPrefix(rawName, "keiyaku_tools")) ?? keiyakuVerb(stripToolPrefix(rawName, "keiyaku"));
}

function keiyakuVerb(suffix: string | null): Verb | null {
  if (!suffix) return null;
  const canonical = suffix.startsWith("debt_") ? `debt.${suffix.slice("debt_".length)}` : suffix;
  return Object.hasOwn(families, canonical) ? canonical as Verb : null;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asString = (v: unknown): string | undefined => (typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined);
const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const singleLine = (s: string) => s.replaceAll(/[\r\n\t]+/gu, " ").replaceAll(/\s+/gu, " ").trim();
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`);
const shortRef = (ref: string | undefined) => ref?.replace(/^refs\/heads\//u, "");
const shortAlias = (a: string | undefined) => (a ? (a.startsWith("@") ? a : `@${a}`) : undefined);
const shortPath = (p: string | undefined) => {
  if (!p) return undefined;
  const parts = p.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : p;
};
const explicitId = (s: string | undefined) => (s && ID_PATTERN.test(s) ? s : undefined);
const firstLine = (s: string | undefined) => s?.split(/\r?\n/u).find((line) => line.trim())?.trim();
const heading = (s: unknown) => firstLine(asString(s))?.replace(/^#+\s*/u, "");

const stateTones: Readonly<Record<string, KeiyakuTone>> = {
  satisfied: "success", accepted: "success", done: "success",
  unsatisfied: "danger", failed: "danger", abandoned: "danger", unavailable: "danger",
  stale: "warning", "applicability-pending": "warning", missing: "warning", active: "warning",
  running: "warning", waiting: "warning", canceled: "warning",
  changed: "accent", bound: "accent",
};
const lifeTones: Readonly<Record<string, KeiyakuTone>> = {
  running: "success", hung: "warning", stranded: "danger", untidy: "danger", stillborn: "danger",
};
const toneOf = (tones: Readonly<Record<string, KeiyakuTone>>, state?: string): KeiyakuTone =>
  state && Object.hasOwn(tones, state) ? tones[state]! : "muted";

const records = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.map(asRecord).filter((record) => record !== undefined) : [];
const facts = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ") || undefined;
function row(label: string, state?: string, detail?: string, id?: string): KeiyakuRow {
  return { id: id ?? null, label, state: state ?? null, tone: toneOf(stateTones, state), detail: detail ?? null, markdown: null, activity: [] };
}

function blockerRows(blockedBy: unknown): KeiyakuRow[] {
  return records(blockedBy).flatMap((edge) => {
    const id = asString(edge.contractId);
    return id ? [row(id, asString(edge.state), "blocked by", id)] : [];
  });
}

function mapDetailsTone(tone: unknown): KeiyakuTone {
  if (tone === "error" || tone === "danger") return "danger";
  if (tone === "success" || tone === "warning" || tone === "accent" || tone === "muted") return tone;
  return "muted";
}

function extractDetails(rec: Record<string, unknown> | undefined) {
  const badges = records(rec?.badges).flatMap((b) => {
    const label = asString(b.label);
    return label ? [{ label, tone: mapDetailsTone(b.tone) }] : [];
  });
  return {
    disposition: asString(rec?.disposition), target: asString(rec?.target), summary: asString(rec?.summary),
    badges, preview: asStrings(rec?.preview),
  };
}

// A mirror holds the provider's bounded invocation, not the original argument object.
function invocation(raw: unknown) {
  const record = asRecord(raw);
  if (record?.kind !== "other") return { args: record };
  const input = asRecord(record.input);
  if (input?.truncated === true) return { notice: "input truncated" };
  if (typeof input?.json === "string") {
    try {
      const args = asRecord(JSON.parse(input.json));
      if (args) return { args };
    } catch {
      // Neither malformed nor partial input can establish intent.
    }
  }
  return { notice: "input unavailable" };
}

function extractInputFields(verb: string, input: Record<string, unknown> | undefined) {
  if (!input) return {};
  let target: string | undefined;
  if (verb === "spawn") {
    const alias = shortAlias(asString(input.alias));
    const name = asString(input.akumaName);
    target = alias && name ? `${alias} (${name})` : (alias ?? name);
  } else if (verb === "wait") {
    const sels = asStrings(input.selectors);
    target = sels.length === 0 ? undefined : sels.length <= 2 ? sels.join(", ") : `${sels[0]} +${sels.length - 1}`;
  } else if (verb === "debt.add") {
    target = asString(input.title);
  } else if (verb === "bind") {
    const forkOf = asString(input.forkOf);
    target = forkOf ? `fork ${forkOf}` : heading(input.terms);
  } else if (verb === "region") {
    if (input.shared !== true) {
      const paths = asStrings(input.paths);
      target = paths.length > 2 ? `${paths[0]} +${paths.length - 1}`
        : paths.join(", ") || (asString(input.selector) ?? asString(input.contract));
    }
  } else if (verb === "arc") {
    target = asString(input.selector) ?? asString(input.contract) ?? heading(input.body);
  } else if (verb === "report") {
    const line = firstLine(asString(input.text));
    target = line ? clip(line, 72) : undefined;
  } else {
    target = asString(input.selector) ?? asString(input.debt) ?? asString(input.contract) ?? asString(input.akuma);
  }

  const subParts: string[] = [];
  if (verb === "spawn") {
    if (asString(input.contract)) subParts.push(asString(input.contract)!);
    if (input.bare === true) subParts.push("bare");
  } else if (verb === "tell") {
    if (input.interrupt === true) subParts.push("interrupt");
    if (asString(input.wait)) subParts.push(`wait ${asString(input.wait)}`);
  } else if (verb === "fork") {
    if (asString(input.at)) subParts.push(`at ${asString(input.at)}`);
    if (asString(input.alias)) subParts.push(asString(input.alias)!);
    if (input.bare === true) subParts.push("bare");
  } else if (verb === "bind") {
    if (input.target === null) subParts.push("→ targetless");
    else if (asString(input.target)) subParts.push(`→ ${shortRef(asString(input.target))}`);
    if (Array.isArray(input.gates)) {
      const gates = asStrings(input.gates);
      subParts.push(gates.length === 0 ? "gates: none" : `gates: ${gates.join(", ")}`);
    }
  } else if (verb === "amend") {
    if (Array.isArray(input.edits) && input.edits.length > 0)
      subParts.push(`${input.edits.length} edit${input.edits.length === 1 ? "" : "s"}`);
    if (input.target === null) subParts.push("→ targetless");
    else if (asString(input.target)) subParts.push(`→ ${shortRef(asString(input.target))}`);
    if (Array.isArray(input.gates)) {
      const gates = asStrings(input.gates);
      subParts.push(gates.length === 0 ? "gates: none" : `gates: ${gates.join(", ")}`);
    }
    if (Array.isArray(input.after)) {
      const after = asStrings(input.after);
      subParts.push(after.length === 0 ? "after: none" : after.length <= 2 ? `after ${after.join(", ")}` : `after ${after[0]} +${after.length - 1}`);
    }
  } else if (verb === "history") {
    const item = asString(input.item);
    if (item && !/^[1-9][0-9]*$/u.test(item)) subParts.push(item);
    if (input.full === true) subParts.push("full");
  } else if (verb === "region") {
    if (input.shared === true) subParts.push("shared");
  } else if (verb === "verify") {
    if (typeof input.index === "number") subParts.push(`check #${input.index}`);
    if (input.includeDirty === true) subParts.push("include dirty");
  } else if (verb === "deliver") {
    if (input.includeDirty === true) subParts.push("include dirty");
  } else if (verb === "wait") {
    if (asString(input.completion)) subParts.push(asString(input.completion)!);
    const dur = asString(input.duration) ?? asString(input.for);
    if (dur) subParts.push(dur);
  } else if (verb === "debt.update") {
    if (asString(input.state)) subParts.push(asString(input.state)!);
    if (typeof input.priority === "number") subParts.push(`P${input.priority}`);
    if (Array.isArray(input.edits) && input.edits.length > 0)
      subParts.push(`${input.edits.length} edit${input.edits.length === 1 ? "" : "s"}`);
  } else if (verb === "ls") {
    if (asString(input.lifecycle)) subParts.push(asString(input.lifecycle)!);
    if (input.mine === true) subParts.push("mine");
  }

  const editsPreview = (verb === "amend" || verb === "debt.update") && Array.isArray(input.edits)
    ? input.edits
        .map((entry) => {
          const item = asRecord(entry);
          return typeof item?.old === "string" && typeof item?.new === "string"
            ? `- ${item.old}\n+ ${item.new}`
            : undefined;
        })
        .filter((line): line is string => line !== undefined)
        .join("\n\n") || undefined
    : undefined;
  const prompt =
    verb === "spawn" || verb === "tell" || verb === "fork"
      ? asString(input.prompt)
      : verb === "amend" || verb === "debt.update"
        ? editsPreview
        : verb === "report"
        ? asString(input.text)
        : verb === "review"
          ? asString(input.summary)
          : verb === "arc"
            ? asString(input.body)
            : verb === "abandon"
              ? asString(input.note)
              : verb === "deliver"
                ? asString(input.message)
                : undefined;

  return { target, subtitle: subParts.join(" · ") || undefined, prompt: verb === "bind" ? asString(input.terms) : prompt };
}

interface StructuredFields {
  target?: string | undefined;
  copyId?: string | undefined;
  subtitle?: string | undefined;
  summary?: string | undefined;
  badges: KeiyakuBadge[];
  rows: KeiyakuRow[];
}

function extractStructuredFields(
  verb: Verb,
  s: Record<string, unknown> | undefined,
  input: Record<string, unknown> | undefined,
): StructuredFields {
  if (!s) return { badges: [], rows: [] };
  const badges: KeiyakuBadge[] = [];
  const rows: KeiyakuRow[] = [];

  if (verb === "verify") {
    const id = asString(s.contractId);
    const verdict = asString(s.verdict);
    if (verdict) badges.push({ label: verdict, tone: toneOf(stateTones, verdict) });
    if (s.placed === true) badges.push({ label: "landed", tone: "success" });
    else if (s.placed === false) {
      const reason = asString(s.reason);
      badges.push({ label: reason && reason !== "gates-unsatisfied" ? reason : "not placed", tone: "warning" });
    }
    const checks = records(s.checks);
    for (const check of checks) {
      const { index } = check;
      const label = facts(typeof index === "number" ? `#${index}` : undefined, asString(check.requirement));
      if (label) rows.push(row(label, asString(check.status), facts(
        asString(check.admission), asString(check.summary), asString(check.retainedPath),
      )));
    }
    const unmet = records(s.unmet);
    for (const problem of unmet) {
      const { index } = problem;
      const label = facts(asString(problem.gate), typeof index === "number" ? `#${index}` : undefined, asString(problem.requirement));
      const prior = asString(problem.priorVerdict);
      if (label) rows.push(row(label, asString(problem.state), facts(
        asString(problem.summary), asString(problem.staleReason), prior ? `prior: ${prior}` : undefined,
      )));
    }
    const blockers = blockerRows(s.blockedBy);
    rows.push(...blockers);
    const passed = checks.filter((check) => check.status === "satisfied").length;
    const summary = facts(
      checks.length ? `${passed}/${checks.length} passed` : undefined,
      unmet.length ? `${unmet.length} unmet` : undefined,
      blockers.length ? `${blockers.length} blocking` : undefined,
    );
    return { target: id, copyId: id, summary, badges, rows };
  }

  if (verb === "wait") {
    const counts = new Map<string, number>();
    for (const m of records(s.members)) {
      const id = asString(m.id);
      const state = asString(m.state);
      if (!id || !state || (m.kind !== "contract" && m.kind !== "akuma")) continue;
      counts.set(state, (counts.get(state) ?? 0) + 1);
      if (m.kind === "contract") {
        rows.push(row(id, state, asString(m.phase), id));
      } else {
        const alias = shortAlias(asString(m.alias));
        const report = asRecord(m.report);
        const answer = asString(m.answer);
        const reportText = asString(report?.text);
        const markdown = answer ?? reportText;
        const detail = facts(alias ? id : undefined, asString(m.life), answer ? undefined : asString(report?.report),
          asString(m.reason), asString(m.detail));
        rows.push({
          ...row(alias ?? id, state, detail, id),
          state: facts(state, asString(m.turn)) ?? null,
          markdown: markdown ? bounded(markdown, 6_000) : null,
          activity: asStrings(m.recent).slice(-8),
        });
      }
    }
    const summary = Array.from(counts, ([state, count]) => `${count} ${state}`).join(" · ") || undefined;
    const copyId = rows.length === 1 ? rows[0]?.id ?? undefined : undefined;
    return { copyId, summary, badges, rows };
  }

  if (verb === "status") {
    const id = asString(s.id);
    if (s.kind === "contract") {
      const phase = asString(s.phase);
      if (phase) badges.push({ label: phase, tone: toneOf(stateTones, phase) });
      for (const [gate, state] of Object.entries(asRecord(s.gates) ?? {})) {
        if (typeof state === "string") badges.push({ label: `${gate}: ${state}`, tone: toneOf(stateTones, state) });
      }
      if (typeof s.behind === "number" && s.behind > 0) badges.push({ label: `behind ${s.behind}`, tone: "warning" });
      else if (s.behind === "unknown") badges.push({ label: "lag unknown", tone: "warning" });
      const blockers = blockerRows(s.blockedBy);
      rows.push(...blockers);
      for (const akuma of records(s.akumas)) {
        const akumaId = asString(akuma.id);
        if (!akumaId) continue;
        const alias = shortAlias(asStrings(akuma.aliases)[0]);
        const life = asString(akuma.life);
        rows.push({ ...row(alias ?? akumaId, life, alias ? akumaId : undefined, akumaId), tone: toneOf(lifeTones, life) });
      }
      const branch = shortRef(asString(s.target));
      const target = asString(s.title) ?? id;
      const conflicts = asStrings(s.conflicts);
      if (blockers.length) badges.push({ label: "blocked", tone: "warning" });
      if (conflicts.length) badges.push({ label: "conflict", tone: "danger" });
      const ref = branch ? `→ ${branch}` : undefined;
      const subtitle = facts(id, ref, shortPath(asString(s.worktree)));
      const summary = conflicts[0] ?? (blockers[0] ? `blocked by ${blockers[0].label}` : facts(id === target ? undefined : id, ref));
      return { target, copyId: id, subtitle, summary, badges, rows };
    }
    if (s.kind === "akuma") {
      const life = asString(s.life);
      if (life) badges.push({ label: life, tone: toneOf(lifeTones, life) });
      const turn = asString(s.turn);
      if (turn) badges.push({ label: turn, tone: "muted" });
      if (typeof s.pending === "number" && s.pending > 0) badges.push({ label: `${s.pending} queued`, tone: "warning" });
      const recent = asStrings(s.recent);
      rows.push(...recent.map((line) => row(line)));
      const subtitle = facts(asString(s.contract), shortPath(asString(s.cwd)));
      const awaiting = asStrings(s.awaiting);
      if (awaiting.length) badges.push({ label: "approval", tone: "warning" });
      const summary = awaiting[0] ?? asString(s.answer) ?? recent.at(-1);
      return { target: id, copyId: id, subtitle, summary, badges, rows };
    }
  }

  if (verb === "reconcile") {
    const contracts = s.kind === "contract" ? [s] : s.kind === "world" ? records(s.contracts) : [];
    const id = s.kind === "contract" ? asString(s.contractId) : s.kind === "akuma" ? asString(s.akumaId) : undefined;
    const upgraded = s.upgradedHearts;
    const hearts = (s.kind === "world" || s.kind === "akuma") && typeof upgraded === "number" && upgraded > 0
      ? `${upgraded} Heart${upgraded === 1 ? "" : "s"} upgraded` : undefined;
    for (const contract of contracts) {
      const contractId = asString(contract.contractId);
      if (!contractId) continue;
      for (const warning of asStrings(contract.warnings)) {
        rows.push({ ...row(contractId, undefined, warning, contractId), tone: "warning" });
      }
    }
    if (rows.length) badges.push({ label: "warning", tone: "warning" });
    return { target: id, copyId: id, summary: facts(hearts, rows[0]?.detail ?? undefined), badges, rows };
  }

  if (verb === "bind") {
    const id = asString(s.contractId);
    const branch = shortRef(asString(s.target));
    if (branch) badges.push({ label: `→ ${branch}`, tone: "accent" });
    const overlaps = asStrings(s.overlaps);
    if (overlaps.length > 0) {
      badges.push({ label: `${overlaps.length} overlap`, tone: "warning" });
      for (const o of overlaps) rows.push({ ...row(o, "overlap"), tone: "warning" });
    }
    const subtitle = facts(id, shortPath(asString(s.worktreePath)));
    return { target: heading(input?.terms) ?? id, copyId: id, subtitle, summary: subtitle, badges, rows };
  }

  if (verb === "spawn") {
    const id = asString(s.akumaId);
    const alias = shortAlias(asString(s.alias) ?? asString(input?.alias));
    const name = asString(input?.akumaName);
    if (asString(s.turn)) badges.push({ label: asString(s.turn)!, tone: "muted" });
    if (s.kind === "spawned" && id) badges.push({ label: "spawned", tone: "success" });
    if (s.undelivered === true) badges.push({ label: "undelivered", tone: "warning" });
    const target = alias && name ? `${alias} (${name})` : (alias ?? id);
    const contract = asString(s.contract) ?? asString(input?.contract);
    const cwd = contract ? undefined : shortPath(asString(s.cwd) ?? asString(input?.cwd));
    const subtitle = facts(id, contract, cwd);
    return { target, copyId: id, subtitle, summary: subtitle, badges, rows };
  }

  if (verb === "tell") {
    const id = asString(s.akumaId);
    const selector = asString(input?.selector);
    const alias = selector?.startsWith("@") ? selector : undefined;
    const turn = asString(s.turn);
    if (s.kind === "told" && id) badges.push({ label: "told", tone: "success" });
    if (turn) badges.push({ label: turn, tone: "muted" });
    if (s.undelivered === true) badges.push({ label: "undelivered", tone: "warning" });
    const outcome = asRecord(s.outcome);
    const outcomeState = asString(outcome?.state);
    if (outcomeState) badges.push({ label: outcomeState, tone: toneOf(stateTones, outcomeState) });
    const observation = asString(s.observation);
    if (observation) badges.push({ label: observation, tone: "warning" });
    const summary = observation ?? (s.undelivered === true ? "input undelivered" : undefined);
    return { target: alias ?? id, copyId: id, subtitle: alias ? id : undefined, summary, badges, rows };
  }

  if (verb === "fork") {
    const child = asString(s.childAkumaId);
    const parent = asString(s.parentAkumaId);
    const alias = shortAlias(asString(s.alias) ?? asString(input?.alias));
    if (asString(s.turn)) badges.push({ label: asString(s.turn)!, tone: "muted" });
    if (s.kind === "forked" && child) badges.push({ label: "forked", tone: "success" });
    const subtitle = facts(alias ? child : undefined, parent ? `from ${parent}` : undefined);
    return { target: alias ?? child, copyId: child, subtitle, badges, rows };
  }

  if (verb === "debt.add") {
    const id = asString(s.id);
    const title = asString(input?.title);
    if (typeof input?.priority === "number") badges.push({ label: `P${input.priority}`, tone: "warning" });
    if (s.kind === "accepted" && id) badges.push({ label: "open", tone: "accent" });
    return { target: title ?? id, copyId: id, subtitle: title ? id : undefined, badges, rows };
  }

  return { badges, rows };
}

function bounded(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const prefix = value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
  return `${prefix}\n… truncated`;
}

const READ_ONLY_VERBS = new Set<Verb>(["show", "history", "ls", "region", "kanshi", "whoami", "status", "wait"]);

function extractDispatchAnswer(verb: Verb, structured: Record<string, unknown> | undefined) {
  if (verb === "tell") return asString(asRecord(structured?.outcome)?.answer);
  if (verb === "spawn") return asString(structured?.answer);
  return undefined;
}

// Preview only the literal operands we can identify without duplicating the CLI grammar.
function shellInvocation(command: unknown) {
  if (typeof command !== "string") return null;
  const [inv, ...rest] = extractCommandInvocations(command);
  if (!inv || rest.length || (inv.program !== "keiyaku" && inv.program !== "kei")) return null;

  const words: (string | undefined)[] = [];
  let options = true, collect = true, stdin = false, json = false, dryRun = false;
  for (let i = 0; i < inv.args.length; i++) {
    const { value, literal } = inv.args[i]!;
    if (options && literal) {
      if (value === "--help" || value === "-h") return null;
      if (value === "--") { options = false; continue; }
      if (value === "--json") { json = true; continue; }
      if (value === "--dry-run") { dryRun = true; continue; }
      if (value === "--include-dirty") continue;
      const flag = value.split("=", 1)[0];
      if (flag === "-C" || flag === "--cwd" || flag === "--repo" || flag === "--world") {
        if (flag === value && (!inv.args[++i] || inv.args[i]!.value.startsWith("-"))) return null;
        continue;
      }
      if (value === "-") { stdin ||= collect; continue; }
      // An unmodeled option may consume the next word; don't guess at operands beyond it.
      if (value.startsWith("-")) { collect = false; continue; }
    }
    if (collect) words.push(literal ? value : undefined);
  }
  const [sub, action] = words;
  const verb = keiyakuVerb(sub === "debt" ? `debt.${action}` : sub ?? null);
  if (!verb) return null;
  const [first, ...tail] = words.slice(sub === "debt" ? 2 : 1);
  const text = stdin ? inv.stdinText : undefined;
  const input: Record<string, unknown> = { dryRun };
  if (verb === "bind") input.terms = text;
  else if (verb === "debt.add") input.title = first;
  else if (verb === "spawn") input.akumaName = first;
  else if (verb === "report") input.text = text ?? first;
  else if (verb === "wait") input.selectors = [first, ...tail];
  else input.selector = first;
  if (verb === "spawn" || verb === "tell" || verb === "fork") input.prompt = text ?? tail[0];
  if (verb === "arc") input.body = text;
  if (verb === "review") input.summary = text;
  return { verb, input, json, command };
}

/** Deterministically project a Paseo `tool_call` timeline item from `details` + `structuredContent`, else plain text. */
export function buildKeiyakuToolCard(
  item: TimelineToolCallLike,
  phase: "streaming" | "complete",
): KeiyakuToolCardData | null {
  const { detail: call } = item;
  const shell = call.type === "shell" ? shellInvocation(call.command) : undefined;
  if (shell === null) return null;
  // Antigravity reports the MCP dispatcher as the tool, with the target inside its arguments.
  const { args: params, notice } = invocation(call.type === "unknown" ? call.input : undefined);
  const dispatched = !shell && item.name === "call_mcp_tool";
  if (dispatched && params?.ServerName !== "keiyaku_tools" && params?.ServerName !== "keiyaku") return null;
  const verb = shell?.verb ?? (dispatched ? keiyakuVerb(asString(params?.ToolName) ?? null) : normalizeKeiyakuToolName(item.name));
  if (verb === null) return null;

  const input = shell?.input ?? (dispatched ? asRecord(params?.Arguments) : params);
  const output = shell || call.type === "unknown" ? call.output : undefined;
  const envelope = extractToolEnvelope(output, item.error);
  const details = extractDetails(envelope.details);
  const rawText = envelope.text ?? asString(asRecord(output)?.message);
  const direct = asRecord(output);
  const result = shell && !shell.json ? undefined : envelope.structured ?? (typeof direct?.kind === "string" ? direct : undefined);
  const structured = extractStructuredFields(verb, result, input);
  const inputFields = extractInputFields(verb, input);
  const failedDispatch = (verb === "spawn" || verb === "fork" || verb === "tell") && result?.kind === "failed";
  const shellFailed = shell && typeof call.exitCode === "number" && call.exitCode !== 0;
  const status = item.status === "completed" && (envelope.isError || failedDispatch || shellFailed) ? "failed" : item.status;
  const errorDisposition = asString(asRecord(asRecord(item.error)?.details)?.disposition) ?? details.disposition;
  const errorText = envelope.errorText ?? (failedDispatch ? asStrings(result?.errors)[0] : undefined) ??
    (!shell && status === "failed" ? extractToolEnvelope(undefined, rawText).errorText : undefined);

  const target = structured.target ?? inputFields.target ?? details.target;
  const copyId = structured.copyId ?? [input?.selector, input?.debt, input?.contract, input?.akuma, details.target]
    .map((value) => explicitId(asString(value))).find(Boolean);
  const badges: KeiyakuBadge[] = [];
  const add = (badge: KeiyakuBadge) => {
    if (!badges.some((b) => b.label === badge.label)) badges.push(badge);
  };
  if (status === "running" || status === "canceled") add({ label: status, tone: "warning" });
  if (status === "failed") add({ label: errorDisposition ?? "failed", tone: "danger" });
  if (notice) add({ label: notice, tone: "warning" });
  if (asRecord(item.metadata)?.truncated === true) add({ label: "partial capture", tone: "warning" });
  for (const badge of structured.badges.length ? structured.badges : details.badges) add(badge);

  const allRows = structured.rows.length ? structured.rows : details.preview.map((line) => row(line));
  const rows = allRows.slice(0, 12);
  if (allRows.length > rows.length) rows.push(row(`… ${allRows.length - rows.length} more rows`));
  const prompt = inputFields.prompt;
  const subtitle = structured.subtitle ?? inputFields.subtitle;
  const dispatchAnswer = status === "completed" ? extractDispatchAnswer(verb, result) : undefined;
  const detail = asString(result?.detail);
  const warning = detail?.split("\n").find((line) => line.startsWith("warning: "));
  if (warning) add({ label: "warning", tone: "warning" });
  const suppressWaitBody = !shell && verb === "wait" && status !== "failed" && structured.rows.length > 0;
  const body = suppressWaitBody ? undefined : (shell ? rawText : dispatchAnswer ?? rawText) ?? envelope.errorFull
    ?? (result ? JSON.stringify(result, null, 2) : undefined);
  const bodyKind: KeiyakuBodyKind = (!shell && dispatchAnswer) || (verb === "history" && input?.item === "answer") ? "answer"
    : verb === "show" ? "document" : verb === "wait" ? "output" : "receipt";
  const isDispatch = verb === "tell" || verb === "spawn" || verb === "fork";
  const preview = !READ_ONLY_VERBS.has(verb) && status === "completed"
    ? (isDispatch ? prompt : undefined) ?? (shell || result ? undefined : firstLine(rawText)) : undefined;
  const summary = warning ?? structured.summary ?? dispatchAnswer ?? details.summary
    ?? (preview ? clip(singleLine(preview), 160) : undefined) ?? subtitle
    ?? (shell && status === "running" && !target ? extractCommandHeadline(shell.command) : undefined);

  const historyItem = verb === "history" ? asString(input?.item) : undefined;
  const cardTitle =
    verb === "deliver" && input?.dryRun === true
      ? "deliver (dry-run)"
      : verb === "surveil" && input?.off === true
        ? "unsurveil"
        : historyItem && /^[1-9][0-9]*$/u.test(historyItem)
          ? `history #${historyItem}`
          : verb;

  return {
    verb,
    toolName: item.name,
    archetype: families[verb],
    status,
    phase,
    title: cardTitle,
    target: target ?? null,
    copyId: copyId ?? null,
    subtitle: subtitle ?? null,
    summary: summary ? clip(singleLine(summary), 280) : null,
    prompt: prompt ? bounded(prompt, 4_000) : null,
    body: body ? bounded(body, 12_000) : null,
    bodyKind,
    error: errorText ? clip(singleLine(errorText), 240) : null,
    badges,
    rows,
  };
}
