import { z } from "zod";
import {
  extractToolEnvelope,
  stripToolPrefix,
} from "@astrosheep/paseo-ui/envelope";
import { extractCommandHeadline, extractCommandInvocations } from "@astrosheep/paseo-ui/shell-command";
import { assertExplicitRepoUse, parseArgv } from "./cli-parse.js";
import type { ParsedInvocation } from "./cli-parse.d.ts";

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
  bind: "gate", amend: "gate", deliver: "gate", verify: "gate", review: "gate", abandon: "gate", reconcile: "gate",
  spawn: "dispatch", fork: "dispatch", tell: "dispatch", kill: "dispatch", report: "dispatch",
  surveil: "observe", wait: "observe", kanshi: "observe", status: "observe", ls: "observe", show: "observe",
  history: "observe", region: "observe", whoami: "observe",
  "debt.add": "debt", "debt.update": "debt",
} satisfies Record<string, KeiyakuArchetype>;
type Verb = keyof typeof families;
const ID_PATTERN = /^(?:kei|aku|debt)\/[A-Za-z0-9._/-]+$/u;

/** Normalize Pi (`keiyaku_spawn`), Claude (`mcp__keiyaku__spawn`), Antigravity (`mcp_keiyaku_tools_spawn`), or Codex (`keiyaku.spawn`) names. */
export function normalizeKeiyakuToolName(rawName: string): Verb | null {
  return keiyakuVerb(stripToolPrefix(rawName, "keiyaku_tools")) ?? keiyakuVerb(stripToolPrefix(rawName, "keiyaku"));
}

function keiyakuVerb(suffix: string | null): Verb | null {
  if (!suffix) return null;
  const canonical = suffix.startsWith("debt_") ? `debt.${suffix.slice("debt_".length)}` : suffix;
  return Object.hasOwn(families, canonical) ? canonical as Verb : null;
}

type Fields = Record<string, unknown>;
const asRecord = (v: unknown): Fields | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Fields) : undefined;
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
const heading = (s: unknown) => /^#[ \t]+(.+)$/u.exec(firstLine(asString(s)) ?? "")?.[1];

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

const present = <T>(value: T | undefined): value is T => value !== undefined;
const records = (v: unknown) => Array.isArray(v) ? v.map(asRecord).filter(present) : [];
const facts = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ") || undefined;
const prefix = (label: string, value?: string) => value === undefined ? undefined : label + value;
const positive = (v: unknown): v is number => typeof v === "number" && v > 0;
const countLabel = (count: number, label: string) => count ? `${count} ${label}` : undefined;
const numberLabel = (label: string, value: unknown) => typeof value === "number" ? `${label}${value}` : undefined;
const branchLabel = (ref: unknown) => prefix("→ ", shortRef(asString(ref)));
const position = (v: unknown) => numberLabel("#", v);
const text = (fields: Fields | undefined, key: string) => asString(fields?.[key]);

function row(label: string, state?: string, detail?: string, id?: string): KeiyakuRow {
  return { id: id ?? null, label, state: state ?? null, tone: toneOf(stateTones, state), detail: detail ?? null, markdown: null, activity: [] };
}

function blockerRows(blockedBy: unknown): KeiyakuRow[] {
  return records(blockedBy).flatMap((edge) => {
    const id = asString(edge.contractId);
    return id ? [row(id, asString(edge.state), "blocked by", id)] : [];
  });
}

function badge(label: string | undefined, tone: KeiyakuTone = toneOf(stateTones, label)) {
  return label ? { label, tone } : undefined;
}

function extractDetails(rec: Fields | undefined) {
  const badges = records(rec?.badges)
    .map((b) => badge(asString(b.label), b.tone === "error" ? "danger" : keiyakuToneSchema.options.find((tone) => tone === b.tone) ?? "muted"))
    .filter(present);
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

const dispatchKinds = { spawn: "spawned", tell: "told", fork: "forked" } as const;
const isDispatch = (verb: Verb): verb is keyof typeof dispatchKinds => Object.hasOwn(dispatchKinds, verb);
const listPreview = (items: string[]) => items.length > 2 ? `${items[0]} +${items.length - 1}` : items.join(", ");
const aliasAndName = (alias?: string, name?: string) => alias && name ? `${alias} (${name})` : alias ?? name;
const authoredField: Partial<Record<Verb, string>> = { bind: "terms", report: "text", review: "summary", abandon: "note", deliver: "message" };

const selector = (i: Fields) => text(i, "selector") ?? text(i, "debt") ?? text(i, "contract") ?? text(i, "akuma");
const flag = (i: Fields, key: string, label = key) => i[key] === true ? label : undefined;
const placement = (i: Fields) => i.target === null ? "→ targetless" : branchLabel(i.target);
const showList = (value: unknown, format: (items: string[]) => string) => Array.isArray(value) ? format(asStrings(value)) : undefined;
const gates = (i: Fields) => showList(i.gates, (names) => `gates: ${names.length ? names.join(", ") : "none"}`);
const includeDirty = (i: Fields) => flag(i, "includeDirty", "include dirty");
const numberedItem = (item: string) => /^[1-9][0-9]*$/u.test(item);

function editFields(i: Fields) {
  const edits = Array.isArray(i.edits) ? i.edits : [];
  const count = countLabel(edits.length, edits.length === 1 ? "edit" : "edits");
  const prompt = records(edits).flatMap(({ old, new: replacement }) =>
    typeof old === "string" && typeof replacement === "string" ? [`- ${old}\n+ ${replacement}`] : [],
  ).join("\n\n") || undefined;
  return { count, prompt };
}

type InputFields = { target?: string | undefined; subtitle?: string | undefined; prompt?: string | undefined };
const inputProjectors: Partial<Record<Verb, (i: Fields) => InputFields>> = {
  spawn: (i) => ({
    target: aliasAndName(shortAlias(text(i, "alias")), text(i, "akumaName")),
    subtitle: facts(text(i, "contract"), flag(i, "bare")),
  }),
  tell: (i) => ({ subtitle: facts(flag(i, "interrupt"), prefix("wait ", text(i, "wait"))) }),
  fork: (i) => ({ subtitle: facts(prefix("at ", text(i, "at")), text(i, "alias"), flag(i, "bare")) }),
  bind: (i) => ({
    target: prefix("fork ", text(i, "forkOf")) ?? heading(i.terms),
    subtitle: facts(placement(i), gates(i)),
  }),
  amend: (i) => {
    const { count, prompt } = editFields(i);
    const after = showList(i.after, (items) => items.length ? `after ${listPreview(items)}` : "after: none");
    return { prompt, subtitle: facts(count, placement(i), gates(i), after) };
  },
  history: (i) => {
    const item = text(i, "item");
    return { subtitle: facts(item && !numberedItem(item) ? item : undefined, flag(i, "full")) };
  },
  region: (i) => ({
    target: i.shared === true ? undefined : listPreview(asStrings(i.paths)) || (text(i, "selector") ?? text(i, "contract")),
    subtitle: flag(i, "shared"),
  }),
  verify: (i) => ({ subtitle: facts(numberLabel("check #", i.index), includeDirty(i)) }),
  deliver: (i) => ({ subtitle: includeDirty(i) }),
  review: (i) => ({ subtitle: text(i, "verdict") }),
  wait: (i) => {
    const selectors = asStrings(i.selectors);
    return {
      target: selectors.length ? listPreview(selectors) : undefined,
      subtitle: facts(text(i, "completion"), text(i, "duration") ?? text(i, "for")),
    };
  },
  report: (i) => {
    const line = firstLine(text(i, "text"));
    return { target: line ? clip(line, 72) : line };
  },
  "debt.add": (i) => ({ target: text(i, "title") }),
  "debt.update": (i) => {
    const { count, prompt } = editFields(i);
    return { prompt, subtitle: facts(text(i, "state"), numberLabel("P", i.priority), count) };
  },
  ls: (i) => ({ subtitle: facts(text(i, "lifecycle"), flag(i, "mine")) }),
};

function extractInputFields(verb: Verb, input: Fields = {}): InputFields {
  const field = isDispatch(verb) ? "prompt" : authoredField[verb];
  return { target: selector(input), prompt: field ? text(input, field) : undefined, ...inputProjectors[verb]?.(input) };
}

type StructuredFields = Omit<InputFields, "prompt"> & {
  copyId?: string | undefined;
  summary?: string | undefined;
  badges?: (KeiyakuBadge | undefined)[];
  rows?: KeiyakuRow[];
};

function projectVerify(s: Fields): StructuredFields {
  const id = text(s, "contractId");
  const reason = text(s, "reason");
  const checks = records(s.checks);
  const unmet = records(s.unmet);
  const blockers = blockerRows(s.blockedBy);
  const checkRows = checks.flatMap((check) => {
    const label = facts(position(check.index), text(check, "requirement"));
    return label ? [row(label, text(check, "status"), facts(text(check, "admission"), text(check, "summary"), text(check, "retainedPath")))] : [];
  });
  const unmetRows = unmet.flatMap((problem) => {
    const label = facts(text(problem, "gate"), position(problem.index), text(problem, "requirement"));
    const detail = facts(text(problem, "summary"), text(problem, "staleReason"), prefix("prior: ", text(problem, "priorVerdict")));
    return label ? [row(label, text(problem, "state"), detail)] : [];
  });
  const passed = checks.filter((check) => check.status === "satisfied").length;
  return {
    target: id, copyId: id,
    badges: [
      badge(text(s, "verdict")),
      s.placed === true ? badge("landed", "success")
        : s.placed === false ? badge(reason && reason !== "gates-unsatisfied" ? reason : "not placed", "warning") : undefined,
    ],
    rows: [...checkRows, ...unmetRows, ...blockers],
    summary: facts(checks.length ? `${passed}/${checks.length} passed` : undefined, countLabel(unmet.length, "unmet"), countLabel(blockers.length, "blocking")),
  };
}

function projectWait(s: Fields): StructuredFields {
  const counts = new Map<string, number>();
  const rows = records(s.members).flatMap((m): KeiyakuRow[] => {
    const id = text(m, "id");
    const state = text(m, "state");
    if (!id || !state || (m.kind !== "contract" && m.kind !== "akuma")) return [];
    counts.set(state, (counts.get(state) ?? 0) + 1);
    if (m.kind === "contract") return [row(id, state, text(m, "phase"), id)];
    const alias = shortAlias(text(m, "alias"));
    const report = asRecord(m.report);
    const answer = text(m, "answer");
    const markdown = answer ?? text(report, "text");
    const detail = facts(alias ? id : undefined, text(m, "life"), answer ? undefined : text(report, "report"),
      flag(m, "quiet", "no new activity"), text(m, "reason"), text(m, "detail"));
    return [{
      ...row(alias ?? id, state, detail, id), state: facts(state, text(m, "turn")) ?? null,
      markdown: markdown ? bounded(markdown, 6_000) : null, activity: asStrings(m.recent).slice(-32),
    }];
  });
  const summary = Array.from(counts, ([state, count]) => `${count} ${state}`).join(" · ") || undefined;
  return { copyId: rows.length === 1 ? rows[0]?.id ?? undefined : undefined, summary, rows };
}

function projectContractStatus(s: Fields): StructuredFields {
  const id = text(s, "id");
  const target = text(s, "title") ?? id;
  const branch = shortRef(text(s, "target"));
  const ref = branch ? `→ ${branch}` : undefined;
  const blockers = blockerRows(s.blockedBy);
  const conflicts = asStrings(s.conflicts);
  const akumas = records(s.akumas).flatMap((akuma) => {
    const akumaId = text(akuma, "id");
    if (!akumaId) return [];
    const alias = shortAlias(asStrings(akuma.aliases)[0]);
    const life = text(akuma, "life");
    return [{ ...row(alias ?? akumaId, life, alias ? akumaId : undefined, akumaId), tone: toneOf(lifeTones, life) }];
  });
  const gates = Object.entries(asRecord(s.gates) ?? {}).map(([gate, state]) =>
    typeof state === "string" ? badge(`${gate}: ${state}`, toneOf(stateTones, state)) : undefined);
  return {
    target, copyId: id, rows: [...blockers, ...akumas],
    subtitle: facts(id, ref, shortPath(text(s, "worktree"))),
    summary: conflicts[0] ?? (blockers[0] ? `blocked by ${blockers[0].label}` : facts(id === target ? undefined : id, ref)),
    badges: [
      badge(text(s, "phase")), ...gates,
      badge(positive(s.behind) ? `behind ${s.behind}` : s.behind === "unknown" ? "lag unknown" : undefined, "warning"),
      blockers.length ? badge("blocked", "warning") : undefined,
      conflicts.length ? badge("conflict", "danger") : undefined,
    ],
  };
}

function projectAkumaStatus(s: Fields): StructuredFields {
  const id = text(s, "id");
  const life = text(s, "life");
  const recent = asStrings(s.recent);
  const awaiting = asStrings(s.awaiting);
  return {
    target: id, copyId: id, rows: recent.map((line) => row(line)),
    subtitle: facts(text(s, "contract"), shortPath(text(s, "cwd"))),
    summary: awaiting[0] ?? text(s, "answer") ?? recent.at(-1),
    badges: [
      badge(life, toneOf(lifeTones, life)), badge(text(s, "turn"), "muted"),
      badge(positive(s.pending) ? `${s.pending} queued` : undefined, "warning"),
      awaiting.length ? badge("approval", "warning") : undefined,
    ],
  };
}

function projectReconcile(s: Fields): StructuredFields {
  const contracts = s.kind === "contract" ? [s] : s.kind === "world" ? records(s.contracts) : [];
  const id = s.kind === "contract" ? text(s, "contractId") : s.kind === "akuma" ? text(s, "akumaId") : undefined;
  const upgraded = s.upgradedHearts;
  const hearts = (s.kind === "world" || s.kind === "akuma") && positive(upgraded)
    ? countLabel(upgraded, upgraded === 1 ? "Heart upgraded" : "Hearts upgraded") : undefined;
  const rows = contracts.flatMap((contract) => {
    const contractId = text(contract, "contractId");
    return contractId ? asStrings(contract.warnings).map((warning) => ({ ...row(contractId, undefined, warning, contractId), tone: "warning" as const })) : [];
  });
  return { target: id, copyId: id, summary: facts(hearts, rows[0]?.detail ?? undefined), badges: rows.length ? [badge("warning", "warning")] : [], rows };
}

function projectDispatch(verb: keyof typeof dispatchKinds, s: Fields, input?: Fields): StructuredFields {
  const tell = verb === "tell";
  const fork = verb === "fork";
  const id = text(s, fork ? "childAkumaId" : "akumaId");
  const selector = text(input, "selector");
  const alias = tell ? (selector?.startsWith("@") ? selector : undefined) : shortAlias(text(s, "alias") ?? text(input, "alias"));
  const kind = dispatchKinds[verb];
  const accepted = s.kind === kind && id ? badge(kind, "success") : undefined;
  const turn = badge(text(s, "turn"), "muted");
  const undelivered = !fork && s.undelivered === true;
  const badges = [...(tell ? [accepted, turn] : [turn, accepted]), undelivered ? badge("undelivered", "warning") : undefined];
  const target = alias ?? id;
  if (tell) {
    const observation = text(s, "observation");
    badges.push(badge(text(asRecord(s.outcome), "state")), badge(observation, "warning"));
    return { target, copyId: id, subtitle: alias ? id : undefined, summary: observation ?? (undelivered ? "input undelivered" : undefined), badges };
  }
  if (fork) return { target, copyId: id, subtitle: facts(alias ? id : undefined, prefix("from ", text(s, "parentAkumaId"))), badges };
  const contract = text(s, "contract") ?? text(input, "contract");
  const subtitle = facts(id, contract, contract ? undefined : shortPath(text(s, "cwd") ?? text(input, "cwd")));
  return { target: aliasAndName(alias, alias ? text(input, "akumaName") : undefined) ?? id, copyId: id, subtitle, summary: subtitle, badges };
}

const structuredProjectors: Partial<Record<Verb, (s: Fields, input?: Fields) => StructuredFields>> = {
  verify: projectVerify,
  wait: projectWait,
  status: (s) => s.kind === "contract" ? projectContractStatus(s) : s.kind === "akuma" ? projectAkumaStatus(s) : {},
  reconcile: projectReconcile,
  bind: (s, input) => {
    const id = text(s, "contractId");
    const branch = shortRef(text(s, "target"));
    const overlaps = asStrings(s.overlaps);
    const subtitle = facts(id, shortPath(text(s, "worktreePath")));
    return {
      target: heading(input?.terms) ?? id, copyId: id, subtitle, summary: subtitle,
      badges: [branch ? badge(`→ ${branch}`, "accent") : undefined, badge(countLabel(overlaps.length, "overlap"), "warning")],
      rows: overlaps.map((label) => ({ ...row(label, "overlap"), tone: "warning" })),
    };
  },
  "debt.add": (s, input) => {
    const id = text(s, "id");
    const title = text(input, "title");
    return {
      target: title ?? id, copyId: id, subtitle: title ? id : undefined,
      badges: [badge(numberLabel("P", input?.priority), "warning"), s.kind === "accepted" && id ? badge("open", "accent") : undefined],
    };
  },
};

function extractStructuredFields(verb: Verb, result?: Fields, input?: Fields): StructuredFields {
  if (!result) return {};
  return isDispatch(verb) ? projectDispatch(verb, result, input) : structuredProjectors[verb]?.(result, input) ?? {};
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

const capturedEditsSchema = z.array(z.strictObject({ old: z.string().min(1), new: z.string() })).nonempty();

function capturedEdits(text: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return capturedEditsSchema.safeParse(value).data;
}

function shellInvocation(command: unknown) {
  if (typeof command !== "string") return null;
  const [inv, ...rest] = extractCommandInvocations(command);
  if (!inv || rest.length || (inv.program !== "keiyaku" && inv.program !== "kei")) return null;
  if (inv.args.some((arg) => !arg.literal)) return null;

  let parsed: ParsedInvocation;
  try {
    parsed = parseArgv(inv.argv.slice(1));
    if ("command" in parsed) assertExplicitRepoUse(parsed.command, parsed.repo);
  } catch {
    return null;
  }
  if (!("command" in parsed) || !("name" in parsed.command)) return null;
  const { name, input, acquire, output } = parsed.command;
  const verb = keiyakuVerb(name === "debt.addDocument" ? "debt.add" : name);
  if (!verb) return null;

  // Uncaptured stdin (e.g. a redirected file) supplies no authored fields.
  const text = inv.stdinText;
  const fields: Record<string, unknown> = {};
  const prompt = acquire?.prompt;
  const promptText = prompt?.kind === "argument" ? prompt.value : prompt?.kind === "stdin" ? text : undefined;
  if (promptText !== undefined) fields[verb === "report" ? "text" : "prompt"] = promptText;
  if (text !== undefined) {
    if (acquire?.markdown) {
      if (name === "debt.addDocument") fields.title = heading(text);
      else fields.terms = text;
    }
    if (acquire?.summary) fields.summary = text;
    if (acquire?.body) fields.body = text;
    const edits = acquire?.edits ? capturedEdits(text) : undefined;
    if (edits !== undefined) fields.edits = edits;
  }
  return { verb, input: { ...input, ...fields }, json: output === "json", command };
}

function normalizeCapture(item: TimelineToolCallLike) {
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
  const direct = asRecord(output);
  return { verb, input, notice, shell, envelope,
    rawText: envelope.text ?? asString(direct?.message),
    result: shell && !shell.json ? undefined : envelope.structured ?? (typeof direct?.kind === "string" ? direct : undefined) };
}

/** Deterministically project a Paseo `tool_call` timeline item from `details` + `structuredContent`, else plain text. */
export function buildKeiyakuToolCard(
  item: TimelineToolCallLike,
  phase: "streaming" | "complete",
): KeiyakuToolCardData | null {
  const capture = normalizeCapture(item);
  if (!capture) return null;
  const { verb, input, notice, shell, envelope, rawText, result } = capture;
  const details = extractDetails(envelope.details);
  const structured = extractStructuredFields(verb, result, input);
  const inputFields = extractInputFields(verb, input);
  const failedDispatch = isDispatch(verb) && result?.kind === "failed";
  const exitCode = item.detail.exitCode;
  const shellFailed = shell && typeof exitCode === "number" && exitCode !== 0;
  const status = item.status === "completed" && (envelope.isError || failedDispatch || shellFailed) ? "failed" : item.status;
  const errorDisposition = asString(asRecord(asRecord(item.error)?.details)?.disposition) ?? details.disposition;
  const errorText = envelope.errorText ?? (failedDispatch ? asStrings(result?.errors)[0] : undefined) ??
    (!shell && status === "failed" ? extractToolEnvelope(undefined, rawText).errorText : undefined);

  const target = structured.target ?? inputFields.target ?? details.target;
  const copyId = structured.copyId ?? [input?.selector, input?.debt, input?.contract, input?.akuma, details.target]
    .map((value) => explicitId(asString(value))).find(Boolean);
  const detail = text(result, "detail");
  const warning = detail?.split("\n").find((line) => line.startsWith("warning: "));
  const projectedBadges = structured.badges?.filter(present);
  const badges = [
    badge(status === "running" || status === "canceled" ? status : undefined, "warning"),
    badge(status === "failed" ? errorDisposition ?? "failed" : undefined, "danger"),
    badge(notice, "warning"),
    asRecord(item.metadata)?.truncated === true ? badge("partial capture", "warning") : undefined,
    ...(projectedBadges?.length ? projectedBadges : details.badges),
    warning ? badge("warning", "warning") : undefined,
  ].filter(present).filter((b, index, all) => all.findIndex(({ label }) => label === b.label) === index);

  const projectedRows = structured.rows ?? [];
  const allRows = projectedRows.length ? projectedRows : details.preview.map((line) => row(line));
  const rows = allRows.slice(0, 12);
  if (allRows.length > rows.length) rows.push(row(`… ${allRows.length - rows.length} more rows`));
  const prompt = inputFields.prompt;
  const subtitle = structured.subtitle ?? inputFields.subtitle;
  const dispatchAnswer = status === "completed" ? extractDispatchAnswer(verb, result) : undefined;
  const suppressWaitBody = !shell && verb === "wait" && status !== "failed" && projectedRows.length > 0;
  const body = suppressWaitBody ? undefined : (shell ? rawText : dispatchAnswer ?? rawText) ?? envelope.errorFull
    ?? (result ? JSON.stringify(result, null, 2) : undefined);
  const bodyKind: KeiyakuBodyKind = (!shell && dispatchAnswer) || (verb === "history" && input?.item === "answer") ? "answer"
    : verb === "show" ? "document" : verb === "wait" ? "output" : "receipt";
  const preview = !READ_ONLY_VERBS.has(verb) && status === "completed"
    ? (isDispatch(verb) ? prompt : undefined) ?? (shell || result ? undefined : firstLine(rawText)) : undefined;
  const summary = warning ?? structured.summary ?? dispatchAnswer ?? details.summary
    ?? (preview ? clip(singleLine(preview), 160) : undefined) ?? subtitle
    ?? (shell && status === "running" && !target ? extractCommandHeadline(shell.command) : undefined);

  const historyItem = verb === "history" ? asString(input?.item) : undefined;
  const cardTitle =
    verb === "deliver" && input?.dryRun === true
      ? "deliver (dry-run)"
      : verb === "surveil" && input?.off === true
        ? "unsurveil"
        : historyItem && numberedItem(historyItem)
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
