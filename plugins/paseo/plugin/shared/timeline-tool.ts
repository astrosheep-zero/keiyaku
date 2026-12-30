import { z } from "zod";
import {
  extractToolEnvelope,
  stripToolPrefix,
} from "@astrosheep/paseo-ui/envelope";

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
  readonly detail: { readonly type: string; readonly input?: unknown; readonly output?: unknown };
}

const families = {
  bind: "gate", amend: "gate", arc: "gate", deliver: "gate", verify: "gate", review: "gate", abandon: "gate", reconcile: "gate",
  spawn: "dispatch", fork: "dispatch", tell: "dispatch", kill: "dispatch", report: "dispatch",
  surveil: "observe", wait: "observe", kanshi: "observe", status: "observe", ls: "observe", show: "observe",
  history: "observe", region: "observe", whoami: "observe",
  "debt.add": "debt", "debt.update": "debt",
} satisfies Record<string, KeiyakuArchetype>;
type Verb = keyof typeof families;
const ID_PATTERN = /\b(?:kei|aku|debt)\/[A-Za-z0-9._/-]+\b/u;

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
const extractId = (s: string | undefined) => (s ? ID_PATTERN.exec(s)?.[0] : undefined);
const firstLine = (s: string) =>
  s.split(/\r?\n/u).map((l) => singleLine(l.replace(/^#+\s*/u, ""))).find((l) => l.length > 0);

function toneForWord(word: string): KeiyakuTone {
  const lower = word.toLowerCase();
  if (["satisfied", "passed", "accepted", "done", "spawned", "forked", "landed", "ok"].includes(lower)) {
    return "success";
  }
  if (["unsatisfied", "failed", "refused", "error", "invalid", "unavailable", "stranded", "hung", "usage"].includes(lower)) {
    return "danger";
  }
  if (["incomplete", "blocked", "stale", "waiting", "running", "pending", "timeout", "canceled", "unplaced", "missing"].includes(lower)) {
    return "warning";
  }
  return "accent";
}

function mapDetailsTone(tone: unknown): KeiyakuTone {
  if (tone === "error" || tone === "danger") return "danger";
  if (tone === "success" || tone === "warning" || tone === "accent" || tone === "muted") return tone;
  return "muted";
}

interface ParsedDetails {
  disposition?: string;
  target?: string;
  summary?: string;
  badges: KeiyakuBadge[];
  preview: string[];
  isError?: boolean;
}

function extractDetails(raw: unknown): ParsedDetails {
  const rec = asRecord(raw);
  if (!rec) return { badges: [], preview: [] };
  const badges: KeiyakuBadge[] = [];
  if (Array.isArray(rec.badges)) {
    for (const item of rec.badges) {
      const b = asRecord(item);
      const label = asString(b?.label);
      if (label) badges.push({ label, tone: mapDetailsTone(b?.tone) });
    }
  }
  const disposition = asString(rec.disposition);
  const target = asString(rec.target);
  const summary = asString(rec.summary);
  return {
    ...(disposition ? { disposition } : {}),
    ...(target ? { target } : {}),
    ...(summary ? { summary } : {}),
    badges,
    preview: asStrings(rec.preview),
    ...(rec.isError === true ? { isError: true } : {}),
  };
}

function extractOutputEnvelope(output: unknown): {
  text?: string;
  structured?: Record<string, unknown>;
  details: ParsedDetails;
  isError?: boolean;
} {
  const env = extractToolEnvelope(output);
  const rec = asRecord(output);
  const details = extractDetails(env.details);
  const structured =
    env.structured ??
    (rec && (typeof rec.kind === "string" || typeof rec.contractId === "string" || typeof rec.akumaId === "string")
      ? rec
      : undefined);
  return {
    ...(env.text !== undefined ? { text: env.text } : {}),
    ...(structured !== undefined ? { structured } : {}),
    details,
    ...(env.isError || details.isError === true ? { isError: true } : {}),
  };
}

function extractError(error: unknown): { text?: string; full?: string; disposition?: string } {
  const rec = asRecord(error);
  const disposition = rec ? asString(asRecord(rec.details)?.disposition) : undefined;
  const env = extractToolEnvelope(undefined, error);
  return {
    ...(env.errorText !== undefined ? { text: env.errorText } : {}),
    ...(env.errorFull !== undefined ? { full: env.errorFull } : {}),
    ...(disposition !== undefined ? { disposition } : {}),
  };
}

function rowFromCheckString(raw: string): KeiyakuRow {
  const idx = raw.indexOf(": ");
  const label = idx < 0 ? raw : raw.slice(0, idx);
  const [state, ...rest] = idx < 0 ? [] : raw.slice(idx + 2).trim().split(/\s+/u);
  return { id: null, label, state: state ?? null, tone: toneForWord(state ?? ""), detail: rest.join(" ") || null, markdown: null, activity: [] };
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
    target = asString(input.forkOf) ? `fork ${asString(input.forkOf)}` : asString(input.terms) ? firstLine(asString(input.terms)!) : undefined;
  } else if (verb === "region") {
    if (input.shared !== true) {
      const paths = asStrings(input.paths);
      target =
        paths.length > 0
          ? paths.length <= 2
            ? paths.join(", ")
            : `${paths[0]} +${paths.length - 1}`
          : (asString(input.selector) ?? asString(input.contract));
    }
  } else if (verb === "arc") {
    target = asString(input.selector) ?? asString(input.contract) ?? (asString(input.body) ? firstLine(asString(input.body)!) : undefined);
  } else if (verb === "report") {
    target = asString(input.text) ? clip(firstLine(asString(input.text)!) ?? asString(input.text)!, 72) : undefined;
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
    if (input.shared === true) subParts.push("--shared");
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

function extractStructuredFields(
  verb: string,
  s: Record<string, unknown> | undefined,
  input: Record<string, unknown> | undefined,
): { target?: string; copyId?: string; subtitle?: string; summary?: string; badges: KeiyakuBadge[]; rows: KeiyakuRow[] } {
  if (!s) return { badges: [], rows: [] };
  const badges: KeiyakuBadge[] = [];
  const rows: KeiyakuRow[] = [];

  if (verb === "verify") {
    const id = asString(s.contractId);
    const verdict = asString(s.verdict);
    if (verdict) badges.push({ label: verdict, tone: toneForWord(verdict) });
    if (s.placed === true) badges.push({ label: "landed", tone: "success" });
    else if (s.placed === false) {
      const reason = asString(s.reason);
      badges.push({ label: reason === "gates-unsatisfied" ? "not placed" : (reason ?? "not placed"), tone: "warning" });
    }
    const checks = asStrings(s.checks);
    const unmet = [...asStrings(s.unmet), ...asStrings(s.blockedBy)];
    for (const c of [...checks, ...unmet]) rows.push(rowFromCheckString(c));
    const passed = rows.slice(0, checks.length).filter(row => row.state === "satisfied" || row.state === "passed").length;
    const summary = [
      checks.length ? `${passed}/${checks.length} passed` : undefined,
      unmet.length ? `${unmet.length} unmet` : undefined,
      rows.find(row => row.tone === "danger")?.label,
    ].filter(Boolean).join(" · ");
    return { ...(id ? { target: id, copyId: id } : {}), ...(summary ? { summary } : {}), badges, rows };
  }

  if (verb === "wait") {
    const members = Array.isArray(s.members) ? s.members : [];
    const counts = new Map<string, number>();
    for (const entry of members) {
      const m = asRecord(entry);
      if (!m) continue;
      const rawId = asString(m.akuma) ?? asString(m.contract) ?? asString(m.id);
      const alias = shortAlias(asString(m.alias));
      const label = alias ?? rawId ?? "?";
      const stateWord = asString(m.state) ?? "unknown";
      const turn = asString(m.turn);
      counts.set(stateWord, (counts.get(stateWord) ?? 0) + 1);
      const reportObj = asRecord(m.report);
      const reportText = asString(reportObj?.text) ?? asString(m.report);
      const answerText = asString(m.answer) ?? reportText ?? asString(m.reason);
      const contractTitle = asString(m.title);
      const rawEvents = Array.isArray(m.events) ? m.events : [];
      const activity = rawEvents
        .map((ev) => (typeof ev === "string" ? singleLine(ev) : asString(asRecord(ev)?.summary) ?? asString(asRecord(ev)?.text)))
        .filter((line): line is string => Boolean(line));
      rows.push({
        id: extractId(rawId) ?? null,
        label,
        state: turn ? `${stateWord} · ${turn}` : stateWord,
        tone: toneForWord(stateWord),
        detail: contractTitle ? clip(singleLine(contractTitle), 140) : (alias && rawId ? rawId : null),
        markdown: answerText ? bounded(answerText, 6000) : null,
        activity: activity.slice(-8),
      });
    }
    const summary = Array.from(counts, ([state, count]) => `${count} ${state}`).join(" · ");
    return { ...(rows.length === 1 && rows[0]?.id ? { copyId: rows[0].id } : {}), ...(summary ? { summary } : {}), badges, rows };
  }

  if (verb === "status") {
    const id = asString(s.id);
    if (s.kind === "contract") {
      const phase = asString(s.phase);
      if (phase) badges.push({ label: phase, tone: toneForWord(phase) });
      for (const [gate, state] of Object.entries(asRecord(s.gates) ?? {})) {
        if (typeof state === "string") badges.push({ label: `${gate.replace(/^verification\b/u, "verify")}: ${state}`, tone: toneForWord(state) });
      }
      if (typeof s.behind === "number" && s.behind > 0) badges.push({ label: `behind ${s.behind}`, tone: "warning" });
      for (const a of asStrings(s.akumas)) rows.push({ id: extractId(a) ?? null, label: a, state: "akuma", tone: "muted", detail: null, markdown: null, activity: [] });
      const branch = shortRef(asString(s.target));
      const target = asString(s.title) ?? id;
      const blocked = asStrings(s.blockedBy);
      const conflicts = asStrings(s.conflicts);
      if (blocked.length) badges.push({ label: "blocked", tone: "warning" });
      if (conflicts.length) badges.push({ label: "conflict", tone: "danger" });
      const detail = conflicts[0] ?? blocked[0] ?? [id === target ? undefined : id, branch ? `→ ${branch}` : undefined].filter(Boolean).join(" · ");
      const subtitle = [id, branch ? `→ ${branch}` : undefined, shortPath(asString(s.worktree))].filter(Boolean).join(" · ") || undefined;
      return {
        ...(target ? { target } : {}),
        ...(id ? { copyId: id } : {}),
        ...(subtitle ? { subtitle } : {}),
        ...(detail ? { summary: clip(singleLine(detail), 160) } : {}),
        badges,
        rows,
      };
    }
    if (s.kind === "akuma") {
      const life = asString(s.life);
      if (life) badges.push({ label: life, tone: toneForWord(life) });
      if (asString(s.turn)) badges.push({ label: asString(s.turn)!, tone: "muted" });
      if (typeof s.pending === "number" && s.pending > 0) badges.push({ label: `${s.pending} queued`, tone: "warning" });
      for (const r of asStrings(s.recent)) rows.push({ id: null, label: r, state: null, tone: "muted", detail: null, markdown: null, activity: [] });
      const subtitle = [asString(s.contract), shortPath(asString(s.cwd))].filter(Boolean).join(" · ") || undefined;
      const awaiting = asStrings(s.awaiting);
      if (awaiting.length) badges.push({ label: "approval", tone: "warning" });
      const summary = awaiting[0] ?? asString(s.answer) ?? asStrings(s.recent).at(-1);
      return { ...(id ? { target: id, copyId: id } : {}), ...(subtitle ? { subtitle } : {}), ...(summary ? { summary } : {}), badges, rows };
    }
  }

  if (verb === "bind") {
    const id = asString(s.contractId);
    const branch = shortRef(asString(s.target));
    if (branch) badges.push({ label: `→ ${branch}`, tone: "accent" });
    const overlaps = asStrings(s.overlaps);
    if (overlaps.length > 0) {
      badges.push({ label: `${overlaps.length} overlap`, tone: "warning" });
      for (const o of overlaps) rows.push({ id: null, label: o, state: "overlap", tone: "warning", detail: null, markdown: null, activity: [] });
    }
    const title = asString(input?.terms) ? firstLine(asString(input?.terms)!) : undefined;
    const target = title ?? id;
    const subtitle = [id, shortPath(asString(s.worktreePath))].filter(Boolean).join(" · ") || undefined;
    return { ...(target ? { target } : {}), ...(id ? { copyId: id } : {}), ...(subtitle ? { subtitle, summary: subtitle } : {}), badges, rows };
  }

  if (verb === "spawn") {
    const id = asString(s.akumaId);
    const alias = shortAlias(asString(s.alias) ?? asString(input?.alias));
    const name = asString(input?.akumaName);
    if (asString(s.turn)) badges.push({ label: asString(s.turn)!, tone: "muted" });
    if (s.kind === "failed") badges.push({ label: "failed", tone: "danger" });
    const target = alias && name ? `${alias} (${name})` : (alias ?? id);
    const contract = asString(s.contract) ?? asString(input?.contract);
    const cwd = contract ? undefined : shortPath(asString(s.cwd) ?? asString(input?.cwd));
    const subtitle = [id, contract, cwd].filter(Boolean).join(" · ") || undefined;
    return {
      ...(target ? { target } : {}),
      ...(id ? { copyId: id } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(subtitle ? { summary: subtitle } : {}),
      badges,
      rows,
    };
  }

  if (verb === "tell") {
    const id = asString(s.akumaId);
    const alias = shortAlias(asString(input?.selector));
    const turn = asString(s.turn);
    if (s.kind === "told") badges.push({ label: "told", tone: "success" });
    else if (s.kind === "failed") badges.push({ label: "failed", tone: "danger" });
    if (turn) badges.push({ label: turn, tone: "muted" });
    if (s.undelivered === true) badges.push({ label: "undelivered", tone: "warning" });
    const outcome = asRecord(s.outcome);
    const outcomeState = asString(outcome?.state);
    if (outcomeState) badges.push({ label: outcomeState, tone: toneForWord(outcomeState) });
    const observation = asString(s.observation);
    if (observation) badges.push({ label: observation, tone: "warning" });
    const target = alias ?? id;
    const subtitle = alias && id ? id : undefined;
    const answer = asString(outcome?.answer);
    const promptPreview = asString(input?.prompt);
    const summary =
      answer ? clip(singleLine(answer), 160)
      : observation ?? (s.undelivered === true ? "input undelivered"
        : promptPreview ? clip(singleLine(promptPreview), 160) : subtitle);
    return {
      ...(target ? { target } : {}),
      ...(id ? { copyId: id } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(summary ? { summary } : {}),
      badges,
      rows,
    };
  }

  if (verb === "fork") {
    const child = asString(s.childAkumaId);
    const parent = asString(s.parentAkumaId);
    const alias = shortAlias(asString(s.alias) ?? asString(input?.alias));
    if (asString(s.turn)) badges.push({ label: asString(s.turn)!, tone: "muted" });
    if (s.kind === "forked") badges.push({ label: "forked", tone: "success" });
    else if (s.kind === "failed") badges.push({ label: "failed", tone: "danger" });
    const target = alias ?? child;
    const subtitle = [alias ? child : undefined, parent ? `from ${parent}` : undefined].filter(Boolean).join(" · ") || undefined;
    return { ...(target ? { target } : {}), ...(child ? { copyId: child } : {}), ...(subtitle ? { subtitle } : {}), badges, rows };
  }

  if (verb === "debt.add") {
    const id = asString(s.id);
    const title = asString(input?.title);
    const target = title ?? id;
    if (typeof input?.priority === "number") badges.push({ label: `P${input.priority}`, tone: "warning" });
    badges.push({ label: "open", tone: "accent" });
    return {
      ...(target ? { target } : {}),
      ...(id ? { copyId: id } : {}),
      ...(title && id ? { subtitle: id } : {}),
      badges,
      rows,
    };
  }

  return { badges, rows };
}

function bounded(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const prefix = value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
  return `${prefix}\n… truncated`;
}

const READ_ONLY_PLAIN_VERBS = new Set<Verb>(["show", "history", "ls", "region", "kanshi"]);

function withoutLiteralTarget(head: string | undefined, selector: string | undefined): string | undefined {
  if (!head || !selector) return head;
  if (head.includes(`  ${selector}`)) return head.replace(`  ${selector}`, "").trim();
  if (head.includes(` ${selector}`)) return head.replace(` ${selector}`, "").trim();
  return head;
}

// Quote structured receipts without scraping multi-line CLI prose into synthetic summaries.
function extractDispatchAnswer(
  verb: Verb,
  structured: Record<string, unknown> | undefined,
  rawText: string | undefined,
): string | undefined {
  if (verb !== "tell" && verb !== "spawn") return undefined;
  const fromStructured =
    verb === "tell"
      ? asString(asRecord(structured?.outcome)?.answer)
      : asString(structured?.answer);
  if (fromStructured?.trim()) return fromStructured.trim();
  if (!rawText) return undefined;
  const lines = rawText.replace(/\r\n/gu, "\n").split("\n");
  const head = lines[0]?.trim() ?? "";
  if (verb === "tell" ? !head.startsWith("✓ told ") : !head.startsWith("✓ spawned ")) return undefined;
  const marker = verb === "tell" ? "  done" : "  answered";
  const markerIdx = lines.findIndex((line, i) => i > 0 && line === marker);
  if (markerIdx === -1) return undefined;
  const tail = lines.slice(markerIdx + 1);
  if (tail.every((line) => line.trim() === "")) return undefined;
  if (tail.some((line) => line.length > 0 && !line.startsWith("  "))) return undefined;
  return tail.map((line) => (line.startsWith("  ") ? line.slice(2) : "")).join("\n").trim() || undefined;
}

function receiptPreview(verb: Verb, text?: string, detail?: string, input?: Record<string, unknown>) {
  const warning = detail?.split("\n").find(line => line.startsWith("warning: "))?.slice("warning: ".length);
  if (READ_ONLY_PLAIN_VERBS.has(verb)) return { alert: warning };
  const raw = text?.trimStart().startsWith("{") ? [] : text?.split(/\r?\n/u) ?? [];
  const head = raw.find(line => line.trim())?.trim();
  // A quoted delivery message may itself contain lines like "placed -> main".
  const note = raw.indexOf("  note");
  if (note >= 0 && (verb === "deliver" || verb === "abandon")) {
    const message = verb === "deliver" ? input?.message : input?.note;
    if (typeof message !== "string") return { line: withoutLiteralTarget(head, asString(input?.selector)), alert: warning };
    raw.splice(note, 1 + message.split(/\r?\n/u).length);
  }
  const lines = raw.filter(line => line.trim());
  const selector = asString(input?.selector);
  if (verb === "surveil" && selector && head?.endsWith(` ${selector}`))
    return { line: head.slice(0, -selector.length).trimEnd(), alert: warning };
  if (families[verb] === "gate" || verb === "status") {
    const dependent = lines.findIndex(line => line.startsWith("  dependent  "));
    const primary = dependent < 0 ? lines : lines.slice(0, dependent);
    const movement = primary.find(line => /^  (?:not placed ·|placed ->|target  (?:placeable|refused|failed|moved))/u.test(line));
    const index = lines.findIndex(line => /^  (?:warning|error|diagnostic)$/u.test(line));
    const issue = warning ?? (index < 0 ? lines.find(line => /^  (?:! |checkout cannot follow )/u.test(line)) : lines[index + 1]);
    const cleanHead = withoutLiteralTarget(head, selector);
    const outcome = verb === "review" || verb === "verify" ? [cleanHead, movement].filter(Boolean).join(" · ") : movement;
    const alert = issue && [movement, issue].filter(Boolean).join(" · ");
    return { line: outcome ?? cleanHead, alert };
  }
  return { line: head, alert: warning };
}

const WAIT_HEAD_RE = /^(?:⧗\s+)?(\d+\s+[a-z]+(?:\s+·\s+\d+\s+[a-z]+)*(?:\s+after\s+\S+)?)$/iu;
const WAIT_MEMBER_RE = /^([✓⧗×!])\s+(.+)$/u;
const WAIT_ACTIVITY_LINE_RE = /^(?:[?!]\s+\S|\s{2}(?:think|run|read|write|edit|mcp|tool|call)\b)/u;

function isWaitMemberHeader(line: string): boolean {
  const match = WAIT_MEMBER_RE.exec(line);
  if (!match) return false;
  const glyph = match[1]!;
  const rest = match[2]!;
  if (glyph === "!" && !/^(?:aku\/|kei\/|@)/u.test(rest)) return false;
  return Boolean(extractId(rest) || /(?:^|\()@[A-Za-z0-9._-]+/u.test(rest));
}

function parseWaitMemberBlock(headerLine: string, bodyLines: string[]): KeiyakuRow {
  const match = WAIT_MEMBER_RE.exec(headerLine)!;
  const glyph = match[1]!;
  const rest = match[2]!;
  const tone: KeiyakuTone = glyph === "✓" ? "success" : glyph === "⧗" ? "warning" : "danger";
  const [rawLeft = rest, ...rightParts] = rest.split(/\s{2,}/u);
  const rawRight = rightParts.join(" · ").trim();
  const id = extractId(rest) ?? null;
  const aliasMatch = /\((@[A-Za-z0-9._-]+)\)|^(@[A-Za-z0-9._-]+)/u.exec(rawLeft);
  const alias = aliasMatch ? (aliasMatch[1] ?? aliasMatch[2]) : undefined;
  const label = alias ?? id ?? rawLeft.trim();
  const cleanedRight = id
    ? rawRight.split(/\s+·\s+/u).filter((part) => part.trim() !== id).join(" · ").trim()
    : rawRight;
  const state = cleanedRight || (glyph === "✓" ? "done" : glyph === "⧗" ? "running" : "failed");

  const trimmedBody = [...bodyLines];
  while (trimmedBody.length > 0 && !trimmedBody.at(-1)!.trim()) trimmedBody.pop();

  let detail: string | null = null;
  const mdLines: string[] = [];
  const activity: string[] = [];
  const pushActivity = (line: string) => {
    const clean = line.trim();
    if (!clean) return;
    if ((clean.startsWith("$ ") || clean.startsWith("detail ")) && activity.length > 0) {
      const suffix = clean.startsWith("detail ") ? clean.replace(/^detail\s+/u, "") : clean;
      activity[activity.length - 1] = `${activity.at(-1)!} · ${suffix}`;
    } else if (/^\*\*[^*]+\*\*$/u.test(clean) && activity.length > 0 && /^think\b/u.test(activity.at(-1)!)) {
      activity[activity.length - 1] = `${activity.at(-1)!} · ${clean.slice(2, -2)}`;
    } else {
      activity.push(clean);
    }
  };

  if (glyph === "⧗") {
    let mode: "none" | "last_done" | "activity" = "none";
    for (const line of trimmedBody) {
      const lastDone = /^\s{2}(last done\s+\S.*)$/u.exec(line);
      if (lastDone) {
        detail = lastDone[1]!.trim();
        mode = "last_done";
        continue;
      }
      if (mode === "last_done") {
        if (line.trim() === "") {
          mdLines.push("");
          continue;
        }
        if (line.startsWith("    ")) {
          mdLines.push(line.slice(4));
          continue;
        }
        mode = "activity";
      }
      if (mode === "activity" || WAIT_ACTIVITY_LINE_RE.test(line) || line.startsWith("  $ ") || line.startsWith("  detail ")) {
        mode = "activity";
        pushActivity(line);
      } else if (line.startsWith("  ")) {
        mdLines.push(line.slice(2));
      } else {
        pushActivity(line);
      }
    }
  } else {
    for (const line of trimmedBody) {
      if (line.trim() === "") mdLines.push("");
      else if (line.startsWith("  ")) mdLines.push(line.slice(2));
      else mdLines.push(line);
    }
  }

  while (mdLines.length > 0 && !mdLines.at(-1)!.trim()) mdLines.pop();
  const markdown = mdLines.length > 0 ? bounded(mdLines.join("\n").trim(), 6_000) : null;
  if (!detail && alias && id) detail = id;

  return {
    id,
    label,
    state,
    tone,
    detail,
    markdown,
    activity: activity.slice(-10),
  };
}

function parseWaitText(rawText: string | undefined): { summary?: string; copyId?: string; rows: KeiyakuRow[] } | null {
  if (!rawText || rawText.trimStart().startsWith("{")) return null;
  const lines = rawText.trimEnd().split(/\r?\n/u);
  let idx = 0;
  while (idx < lines.length && !lines[idx]!.trim()) idx += 1;
  let headSummary: string | undefined;
  if (idx < lines.length) {
    const headMatch = WAIT_HEAD_RE.exec(lines[idx]!.trim());
    if (headMatch) {
      headSummary = headMatch[1]!.trim();
      idx += 1;
    }
  }
  const blocks: { header: string; body: string[] }[] = [];
  for (; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    if (isWaitMemberHeader(line)) {
      blocks.push({ header: line, body: [] });
    } else if (blocks.length > 0) {
      blocks.at(-1)!.body.push(line);
    } else if (line.trim()) {
      return null;
    }
  }
  if (blocks.length === 0) return null;
  const rows = blocks.map((b) => parseWaitMemberBlock(b.header, b.body));
  const summary =
    headSummary ??
    (rows.length === 1
      ? [rows[0]!.state, rows[0]!.markdown ? clip(singleLine(firstLine(rows[0]!.markdown) ?? ""), 140) : undefined]
          .filter(Boolean)
          .join(" · ")
      : undefined);
  return {
    ...(rows.length === 1 && rows[0]?.id ? { copyId: rows[0].id } : {}),
    ...(summary ? { summary } : {}),
    rows,
  };
}

/** Deterministically project a Paseo `tool_call` timeline item from `details` + `structuredContent`, else plain text. */
export function buildKeiyakuToolCard(
  item: TimelineToolCallLike,
  phase: "streaming" | "complete",
): KeiyakuToolCardData | null {
  // Antigravity reports the MCP dispatcher as the tool, with the target inside its arguments.
  const { args: params, notice } = invocation(item.detail.type === "unknown" ? item.detail.input : undefined);
  const dispatched = item.name === "call_mcp_tool";
  if (dispatched && params?.ServerName !== "keiyaku_tools" && params?.ServerName !== "keiyaku") return null;
  const verb = dispatched ? keiyakuVerb(asString(params?.ToolName) ?? null) : normalizeKeiyakuToolName(item.name);
  if (verb === null) return null;

  const input = dispatched ? asRecord(params?.Arguments) : params;
  const envelope = item.detail.type === "unknown" ? extractOutputEnvelope(item.detail.output) : { details: { badges: [], preview: [] } };
  const rawText = envelope.text ?? asString(asRecord(item.detail.output)?.message);
  const structured = extractStructuredFields(verb, envelope.structured, input);
  const parsedWaitText = verb === "wait" && structured.rows.length === 0 ? parseWaitText(rawText) : null;
  const inputFields = extractInputFields(verb, input);
  const archetype = families[verb];
  const failedCreation = (verb === "spawn" || verb === "fork") && envelope.structured?.kind === "failed";
  const effectiveStatus: KeiyakuStatus = item.status === "completed" && (envelope.isError || failedCreation) ? "failed" : item.status;

  const errorInfo = extractError(item.error);
  const errorDisposition = errorInfo.disposition ?? envelope.details.disposition;
  const errorText = errorInfo.text ?? (failedCreation ? asStrings(envelope.structured?.errors)[0] : undefined) ??
    (effectiveStatus === "failed" && rawText ? extractError(rawText).text : undefined);

  const target = structured.target ?? inputFields.target ?? envelope.details.target;
  const copyId =
    structured.copyId ??
    parsedWaitText?.copyId ??
    extractId(asString(input?.selector)) ??
    extractId(asString(input?.debt)) ??
    extractId(asString(input?.contract)) ??
    extractId(envelope.details.target) ??
    (verb === "spawn" || verb === "fork" || verb === "tell" ? extractId(rawText) : undefined);

  const statusBadge: KeiyakuBadge | undefined =
    effectiveStatus === "running"
      ? { label: "running", tone: "warning" }
      : effectiveStatus === "failed"
        ? { label: errorDisposition ?? "failed", tone: "danger" }
        : effectiveStatus === "canceled"
          ? { label: "canceled", tone: "warning" }
          : undefined;

  const badges = statusBadge ? [statusBadge] : [];
  const add = (badge: KeiyakuBadge) => {
    if (!badges.some(b => b.label === badge.label)) badges.push(badge);
  };
  if (notice) add({ label: notice, tone: "warning" });
  if (asRecord(item.metadata)?.truncated === true) add({ label: "partial capture", tone: "warning" });
  for (const badge of structured.badges.length ? structured.badges : envelope.details.badges) add(badge);
  if (effectiveStatus === "completed" && structured.badges.length === 0 && envelope.details.badges.length === 0) {
    if (verb === "tell") add({ label: "told", tone: "success" });
    else if (verb === "spawn") add({ label: "spawned", tone: "success" });
    else if (verb === "fork") add({ label: "forked", tone: "success" });
  }
  const allRows = structured.rows.length
    ? structured.rows
    : parsedWaitText?.rows.length
      ? parsedWaitText.rows
      : envelope.details.preview.map(line => ({
          id: extractId(line) ?? null, label: line, state: null, tone: "muted" as const, detail: null, markdown: null, activity: [] as string[],
        }));
  const rows = allRows.slice(0, 12);
  if (allRows.length > rows.length) rows.push({
    id: null, label: `… ${allRows.length - rows.length} more rows`, state: null, tone: "muted", detail: null, markdown: null, activity: [],
  });
  const prompt = inputFields.prompt;
  const subtitle = structured.subtitle ?? inputFields.subtitle;
  const dispatchAnswer =
    effectiveStatus === "completed" ? extractDispatchAnswer(verb, envelope.structured, rawText) : undefined;
  if (dispatchAnswer) add({ label: "done", tone: "success" });
  const suppressWaitBody = verb === "wait" && effectiveStatus !== "failed" && rows.length > 0;
  const body = suppressWaitBody
    ? undefined
    : (dispatchAnswer ?? rawText ?? errorInfo.full ?? (envelope.structured ? JSON.stringify(envelope.structured, null, 2) : undefined));
  const bodyKind: KeiyakuBodyKind =
    dispatchAnswer || (verb === "history" && subtitle === "answer")
      ? "answer"
      : verb === "show"
        ? "document"
        : verb === "wait"
          ? "output"
          : "receipt";
  const receipt = receiptPreview(verb, rawText, asString(envelope.structured?.detail), input);
  const dispatchPromptPreview =
    (verb === "tell" || verb === "spawn" || verb === "fork") &&
    effectiveStatus === "completed" &&
    prompt &&
    !asString(input?.wait) &&
    !receipt.alert
      ? clip(singleLine(prompt), 160)
      : undefined;
  const summary =
    receipt.alert ??
    structured.summary ??
    (dispatchAnswer ? clip(singleLine(dispatchAnswer), 160) : undefined) ??
    parsedWaitText?.summary ??
    envelope.details.summary ??
    dispatchPromptPreview ??
    receipt.line ??
    subtitle;
  if (receipt.alert && effectiveStatus !== "failed") add({ label: "warning", tone: "warning" });

  const historyItem = verb === "history" ? asString(input?.item) : undefined;
  const cardTitle =
    verb === "deliver" && input?.dryRun === true
      ? "deliver --dry-run"
      : verb === "surveil" && input?.off === true
        ? "unsurveil"
        : historyItem && /^[1-9][0-9]*$/u.test(historyItem)
          ? `history #${historyItem}`
          : verb;

  return {
    verb,
    toolName: item.name,
    archetype,
    status: effectiveStatus,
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
