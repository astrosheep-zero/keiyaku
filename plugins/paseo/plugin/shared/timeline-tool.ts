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
});
export type KeiyakuRow = z.infer<typeof keiyakuRowSchema>;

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
  readonly detail: { readonly type: string; readonly input?: unknown; readonly output?: unknown };
}

const KNOWN_VERBS = new Set([
  "bind", "amend", "arc", "deliver", "verify", "review", "abandon", "show", "reconcile",
  "spawn", "fork", "tell", "surveil", "kill", "wait", "history", "report", "whoami",
  "kanshi", "status", "ls", "region", "debt.add", "debt.update",
]);
const DISPATCH_VERBS = new Set(["spawn", "fork", "tell", "report"]);
const GATE_VERBS = new Set(["bind", "amend", "arc", "deliver", "verify", "review", "abandon"]);
const OBSERVE_VERBS = new Set(["wait", "kanshi", "status", "ls", "show", "history", "region", "whoami"]);
const ID_PATTERN = /\b(?:kei|aku|debt)\/[A-Za-z0-9._/-]+\b/u;

/** Normalize Pi (`keiyaku_spawn`), Claude (`mcp__keiyaku__spawn`), or Codex (`keiyaku.spawn`) names. */
export function normalizeKeiyakuToolName(rawName: string): string | null {
  return keiyakuVerb(stripToolPrefix(rawName, "keiyaku"));
}

function keiyakuVerb(suffix: string | null): string | null {
  if (!suffix) return null;
  const canonical = suffix.startsWith("debt_") ? `debt.${suffix.slice("debt_".length)}` : suffix;
  return KNOWN_VERBS.has(canonical) ? canonical : null;
}

export function classifyKeiyakuArchetype(verb: string): KeiyakuArchetype {
  if (DISPATCH_VERBS.has(verb)) return "dispatch";
  if (GATE_VERBS.has(verb)) return "gate";
  if (OBSERVE_VERBS.has(verb)) return "observe";
  return "debt";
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
  if (["satisfied", "passed", "accepted", "done", "idle", "spawned", "forked", "landed", "ok", "changed"].includes(lower)) {
    return "success";
  }
  if (["unsatisfied", "failed", "refused", "error", "invalid", "unavailable", "abandoned", "stranded", "usage"].includes(lower)) {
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
  const text = raw.replace(/\(verification:sha256:([0-9a-f]{7})[0-9a-f]*\)/gu, "(verify:$1)").replace(/\s*\(gate:[^)]+\)/gu, "");
  const tone: KeiyakuTone = /\b(?:passed|satisfied)\b/iu.test(text)
    ? "success"
    : /\b(?:failed|unsatisfied)\b/iu.test(text)
      ? "danger"
      : "warning";
  const idx = text.indexOf(":");
  if (idx < 0) return { id: null, label: text, state: null, tone, detail: null };
  return { id: null, label: text.slice(0, idx).trim(), state: text.slice(idx + 1).trim(), tone, detail: null };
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
    const paths = asStrings(input.paths);
    target = paths.length > 0 ? (paths.length <= 2 ? paths.join(", ") : `${paths[0]} +${paths.length - 1}`) : asString(input.contract);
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
    if (input.bare === true) subParts.push("bare");
  } else if (verb === "verify") {
    if (typeof input.index === "number") subParts.push(`check #${input.index}`);
    if (input.includeDirty === true) subParts.push("include dirty");
  } else if (verb === "deliver") {
    if (input.dryRun === true) subParts.push("dry-run");
    if (input.includeDirty === true) subParts.push("include dirty");
  } else if (verb === "wait") {
    if (asString(input.completion)) subParts.push(asString(input.completion)!);
    const dur = asString(input.duration) ?? asString(input.for);
    if (dur) subParts.push(dur);
  } else if (verb === "debt.update") {
    if (asString(input.state)) subParts.push(asString(input.state)!);
    if (typeof input.priority === "number") subParts.push(`P${input.priority}`);
  } else if (verb === "surveil") {
    subParts.push(input.off === true ? "release" : "watch");
  } else if (verb === "ls") {
    if (asString(input.lifecycle)) subParts.push(asString(input.lifecycle)!);
    if (input.mine === true) subParts.push("mine");
  }

  const prompt =
    verb === "spawn" || verb === "tell"
      ? asString(input.prompt)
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

  return { target, subtitle: subParts.join(" · ") || undefined, prompt };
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
    for (const c of asStrings(s.checks)) rows.push(rowFromCheckString(c));
    for (const u of [...asStrings(s.unmet), ...asStrings(s.details).filter((l) => !l.startsWith("reason:"))]) {
      rows.push(rowFromCheckString(u));
    }
    return {
      ...(id ? { target: id, copyId: id } : {}),
      ...(asString(s.detail) ? { summary: singleLine(asString(s.detail)!) } : {}),
      badges,
      rows,
    };
  }

  if (verb === "wait") {
    const members = Array.isArray(s.members) ? s.members : [];
    let done = 0;
    for (const entry of members) {
      const m = asRecord(entry);
      if (!m) continue;
      const id = asString(m.id) ?? "?";
      const state = asString(m.state) ?? "unknown";
      if (["done", "idle", "changed", "accepted", "abandoned"].includes(state)) done += 1;
      const detail = asString(m.report) ?? asString(m.reason) ?? asString(m.answer);
      rows.push({
        id: extractId(id) ?? null,
        label: id,
        state,
        tone: toneForWord(state),
        detail: detail ? clip(singleLine(detail), 140) : null,
      });
    }
    if (members.length > 0) badges.push({ label: `${done}/${members.length} done`, tone: done === members.length ? "success" : "warning" });
    return { ...(rows[0]?.id ? { copyId: rows[0].id } : {}), badges, rows };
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
      for (const a of asStrings(s.akumas)) rows.push({ id: extractId(a) ?? null, label: a, state: "akuma", tone: "muted", detail: null });
      const branch = shortRef(asString(s.target));
      const target = asString(s.title) ?? id;
      const detail = asString(s.detail);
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
      for (const r of asStrings(s.recent).slice(0, 5)) rows.push({ id: null, label: r, state: null, tone: "muted", detail: null });
      const subtitle = [asString(s.contract), shortPath(asString(s.cwd))].filter(Boolean).join(" · ") || undefined;
      const summary = asString(s.answer) ? clip(singleLine(asString(s.answer)!), 140) : undefined;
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
      for (const o of overlaps) rows.push({ id: null, label: o, state: "overlap", tone: "warning", detail: null });
    }
    const title = asString(input?.terms) ? firstLine(asString(input?.terms)!) : undefined;
    const target = title ?? id;
    const subtitle = [id, shortPath(asString(s.worktreePath))].filter(Boolean).join(" · ") || undefined;
    return { ...(target ? { target } : {}), ...(id ? { copyId: id } : {}), ...(subtitle ? { subtitle } : {}), badges, rows };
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
      ...(asString(s.detail) ? { summary: singleLine(asString(s.detail)!) } : {}),
      badges,
      rows,
    };
  }

  if (verb === "fork") {
    const child = asString(s.childAkumaId);
    const parent = asString(s.parentAkumaId);
    badges.push({ label: "forked", tone: "success" });
    return { ...(child ? { target: child, copyId: child } : {}), ...(parent ? { subtitle: `from ${parent}` } : {}), badges, rows };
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

/** Deterministically project a Paseo `tool_call` timeline item from `details` + `structuredContent`, else plain text. */
export function buildKeiyakuToolCard(
  item: TimelineToolCallLike,
  phase: "streaming" | "complete",
): KeiyakuToolCardData | null {
  // Antigravity reports the MCP dispatcher as the tool, with the target inside its arguments.
  const params = item.detail.type === "unknown" ? asRecord(item.detail.input) : undefined;
  const dispatched = item.name === "call_mcp_tool";
  if (dispatched && params?.ServerName !== "keiyaku_tools" && params?.ServerName !== "keiyaku") return null;
  const verb = dispatched ? keiyakuVerb(asString(params?.ToolName) ?? null) : normalizeKeiyakuToolName(item.name);
  if (verb === null) return null;

  const input = dispatched ? asRecord(params?.Arguments) : params;
  const envelope = item.detail.type === "unknown" ? extractOutputEnvelope(item.detail.output) : { details: { badges: [], preview: [] } };
  const rawText = envelope.text?.trim();
  const structured = extractStructuredFields(verb, envelope.structured, input);
  const inputFields = extractInputFields(verb, input);
  const archetype = classifyKeiyakuArchetype(verb);
  const effectiveStatus: KeiyakuStatus = item.status === "completed" && envelope.isError === true ? "failed" : item.status;

  const errorInfo = extractError(item.error);
  const errorDisposition = errorInfo.disposition ?? envelope.details.disposition;
  const errorText = errorInfo.text ?? (effectiveStatus === "failed" && rawText ? extractError(rawText).text : undefined);

  const target = structured.target ?? inputFields.target ?? envelope.details.target;
  const copyId =
    structured.copyId ??
    extractId(target) ??
    extractId(asString(input?.selector)) ??
    extractId(asString(input?.debt)) ??
    extractId(asString(input?.contract));

  const statusBadge: KeiyakuBadge | undefined =
    effectiveStatus === "running"
      ? { label: "running", tone: "warning" }
      : effectiveStatus === "failed"
        ? { label: errorDisposition ?? "failed", tone: "danger" }
        : effectiveStatus === "canceled"
          ? { label: "canceled", tone: "warning" }
          : undefined;

  const extraBadges: KeiyakuBadge[] = [];
  if (structured.badges.length > 0) {
    extraBadges.push(...structured.badges);
  } else if (envelope.details.badges.length > 0) {
    extraBadges.push(...envelope.details.badges.filter((b) => b.label !== statusBadge?.label));
  } else if (verb === "review" && effectiveStatus === "completed" && asString(input?.verdict)) {
    const verdict = asString(input?.verdict)!;
    extraBadges.push({ label: verdict, tone: toneForWord(verdict) });
  }
  const badges = [...(statusBadge ? [statusBadge] : []), ...extraBadges].slice(0, 5);

  const rows: KeiyakuRow[] =
    structured.rows.length > 0
      ? structured.rows.slice(0, 12)
      : envelope.details.preview.slice(0, 8).map((line) => ({ id: extractId(line) ?? null, label: line, state: null, tone: "muted", detail: null }));

  const prompt = inputFields.prompt;
  const rawSummary = structured.summary ?? (structured.rows.length === 0 ? envelope.details.summary : undefined);
  const summary = rawSummary && prompt && singleLine(rawSummary) === singleLine(prompt) ? undefined : rawSummary;
  const subtitle = structured.subtitle ?? inputFields.subtitle;

  const rawLines = rawText ? rawText.split(/\r?\n/u).filter((l) => l.trim().length > 0).length : 0;
  // The dispatcher forwards plain text only. It may be the only receipt carrying a new ID.
  const textReceipt = dispatched && rawText !== undefined && envelope.structured === undefined;
  const omitShortReceipt =
    !textReceipt &&
    effectiveStatus !== "failed" &&
    ((verb === "verify" && rows.length > 0 && rawLines <= rows.length + 2) ||
      (verb === "spawn" && prompt !== undefined) ||
      (verb === "debt.add" && rawLines <= 2));
  const bodySource =
    !textReceipt && verb === "bind" && asString(input?.terms)
      ? asString(input?.terms)!
      : omitShortReceipt
        ? undefined
        : (rawText ?? errorInfo.full);
  const body = bodySource && bodySource.length > 0 ? bodySource.slice(0, 12_000) : undefined;

  return {
    verb,
    toolName: item.name,
    archetype,
    status: effectiveStatus,
    phase,
    title: verb,
    target: target ?? null,
    copyId: copyId ?? null,
    subtitle: subtitle ?? null,
    summary: summary ?? null,
    prompt: prompt ? prompt.slice(0, 4_000) : null,
    body: body ?? null,
    error: errorText ? clip(singleLine(errorText), 240) : null,
    badges,
    rows,
  };
}
