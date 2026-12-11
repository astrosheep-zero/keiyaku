import type { Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { describeModelTools } from "../library/model-tools.js";

export type ModelToolVerb = ReturnType<typeof describeModelTools>[number]["verb"];
export type KeiyakuArchetype = "dispatch" | "gate" | "observe" | "debt";
export type KeiyakuTone = "accent" | "success" | "warning" | "error" | "muted";
export type KeiyakuBadge = Readonly<{ label: string; tone: KeiyakuTone }>;

export type KeiyakuToolDetails = Readonly<{
  disposition: string;
  verb: string;
  archetype: KeiyakuArchetype;
  target?: string;
  summary?: string;
  badges?: readonly KeiyakuBadge[];
  preview?: readonly string[];
  isError?: boolean;
}>;

type RenderComponent = { invalidate(): void; render(width: number): string[] };
type ToolResultLike = Readonly<{
  content?: readonly { type: string; text?: string }[];
  details?: unknown;
  isError?: boolean;
  structuredContent?: unknown;
}>;

const DISPATCH_VERBS = new Set(["spawn", "fork", "tell", "report"]);
const GATE_VERBS = new Set(["bind", "amend", "arc", "deliver", "verify", "review", "abandon"]);
const OBSERVE_VERBS = new Set(["wait", "kanshi", "status", "ls", "show", "history", "region", "whoami"]);
const ERROR_DISPOSITIONS = new Set(["failed", "refused", "invalid", "unavailable", "error", "usage"]);
const WARN_DISPOSITIONS = new Set(["incomplete", "blocked", "stale", "unsatisfied", "timeout", "canceled"]);

export function archetypeForVerb(verb: string): KeiyakuArchetype {
  if (DISPATCH_VERBS.has(verb)) return "dispatch";
  if (GATE_VERBS.has(verb)) return "gate";
  if (OBSERVE_VERBS.has(verb)) return "observe";
  return "debt";
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asString = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const singleLine = (s: string) =>
  s
    .replaceAll(/[\r\n\t\u0000-\u001f\u007f]+/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
const clip = (s: string, max: number) =>
  max <= 1 ? (max === 1 ? "…" : "") : s.length <= max ? s : `${s.slice(0, max - 1)}…`;
const shortRef = (ref: string | undefined) => ref?.replace(/^refs\/heads\//u, "");
const joinParts = (parts: readonly (string | undefined)[]) =>
  parts.filter((p): p is string => Boolean(p)).join(" · ") || undefined;

function firstLine(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/u)) {
    const line = singleLine(raw.replace(/^#+\s*/u, ""));
    if (line.length > 0) return line;
  }
  return undefined;
}

function extractResultText(result: ToolResultLike): string {
  return (result.content ?? [])
    .flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : []))
    .join("\n")
    .trim();
}

function targetFromArgs(verb: string, args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined;
  switch (verb) {
    case "spawn": {
      const alias = asString(args.alias);
      const name = asString(args.akumaName);
      return alias && name ? `${alias} (${name})` : (alias ?? name);
    }
    case "wait": {
      const list = asStrings(args.selectors);
      return list.length === 0 ? undefined : list.length <= 2 ? list.join(", ") : `${list[0]}, +${list.length - 1}`;
    }
    case "debt.add":
      return asString(args.title);
    case "bind":
      return asString(args.forkOf)
        ? `fork ${asString(args.forkOf)}`
        : asString(args.terms)
          ? firstLine(asString(args.terms)!)
          : undefined;
    case "arc":
      return asString(args.selector) ?? (asString(args.body) ? firstLine(asString(args.body)!) : undefined);
    case "report":
      return asString(args.text) ? firstLine(asString(args.text)!) : undefined;
    case "region": {
      const paths = asStrings(args.paths);
      return paths.length > 0
        ? paths.length <= 2
          ? paths.join(", ")
          : `${paths[0]}, +${paths.length - 1}`
        : asString(args.contract);
    }
    default:
      return asString(args.selector) ?? asString(args.debt) ?? asString(args.contract) ?? asString(args.akuma);
  }
}

function callQualifier(verb: string, args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined;
  const quote = (v: unknown) => {
    const text = asString(v);
    return text === undefined ? undefined : `"${clip(singleLine(text), 56)}"`;
  };
  switch (verb) {
    case "spawn":
      return joinParts([asString(args.contract), args.bare === true ? "bare" : undefined, quote(args.prompt)]);
    case "tell":
      return joinParts([
        args.interrupt === true ? "interrupt" : undefined,
        asString(args.wait) ? `wait ${asString(args.wait)}` : undefined,
        quote(args.prompt),
      ]);
    case "fork":
      return joinParts([
        asString(args.at) ? `@${asString(args.at)}` : undefined,
        args.bare === true ? "bare" : undefined,
      ]);
    case "review":
      return joinParts([
        asString(args.verdict),
        asString(args.summary) ? clip(singleLine(asString(args.summary)!), 48) : undefined,
      ]);
    case "verify":
      return joinParts([
        typeof args.index === "number" ? `#${args.index}` : undefined,
        args.includeDirty === true ? "dirty" : undefined,
      ]);
    case "deliver":
      return joinParts([
        args.dryRun === true ? "dry-run" : undefined,
        args.includeDirty === true ? "dirty" : undefined,
      ]);
    case "wait":
      return joinParts([asString(args.completion), asString(args.duration)]);
    case "debt.update":
      return joinParts([asString(args.state), typeof args.priority === "number" ? `p${args.priority}` : undefined]);
    case "ls":
      return joinParts([asString(args.lifecycle), args.mine === true ? "mine" : undefined]);
    case "surveil":
      return args.off === true ? "off" : undefined;
    default:
      return undefined;
  }
}

const gateTone = (value: string): KeiyakuTone =>
  value === "satisfied" || value === "passed" || value === "accepted"
    ? "success"
    : value === "unsatisfied" || value === "failed"
      ? "error"
      : "warning";

type StructuredSummary = { target?: string; summary?: string; badges: KeiyakuBadge[]; preview?: string[] };

function summarizeStructured(verb: string, s: Record<string, unknown> | undefined): StructuredSummary {
  if (s === undefined) return { badges: [] };
  const badges: KeiyakuBadge[] = [];
  if (verb === "verify") {
    const verdict = asString(s.verdict);
    if (verdict) badges.push({ label: verdict, tone: gateTone(verdict) });
    if (s.placed === true) badges.push({ label: "landed", tone: "success" });
    else if (s.placed === false) {
      const reason = asString(s.reason);
      badges.push({ label: reason === "gates-unsatisfied" ? "not placed" : (reason ?? "not placed"), tone: "warning" });
    }
    const checks = asStrings(s.checks);
    const unmet = [...asStrings(s.unmet), ...asStrings(s.details).filter((l) => !l.startsWith("reason:"))];
    const summary = joinParts([
      checks.length > 0 ? `${checks.length} check${checks.length === 1 ? "" : "s"}` : undefined,
      unmet.length > 0 ? `${unmet.length} unmet` : undefined,
    ]);
    const target = asString(s.contractId);
    return {
      ...(target ? { target } : {}),
      ...(summary ? { summary } : {}),
      badges,
    };
  }
  if (verb === "wait") {
    const members = Array.isArray(s.members) ? s.members : [];
    const preview: string[] = [];
    let done = 0;
    for (const raw of members) {
      const m = asRecord(raw);
      if (!m) continue;
      const state = asString(m.state) ?? "unknown";
      if (["done", "idle", "changed", "accepted", "abandoned"].includes(state)) done += 1;
      const extra = asString(m.report) ?? asString(m.reason) ?? asString(m.answer);
      preview.push(`${asString(m.id) ?? "?"} · ${state}${extra ? ` — ${clip(singleLine(extra), 72)}` : ""}`);
    }
    if (members.length > 0)
      badges.push({ label: `${done}/${members.length} done`, tone: done === members.length ? "success" : "warning" });
    return { ...(preview[0] ? { summary: preview[0] } : {}), badges, preview };
  }
  if (verb === "status") {
    const target = asString(s.id);
    if (s.kind === "contract") {
      const phase = asString(s.phase);
      if (phase)
        badges.push({
          label: phase,
          tone: phase === "accepted" ? "success" : phase === "abandoned" ? "muted" : "accent",
        });
      for (const [gate, state] of Object.entries(asRecord(s.gates) ?? {})) {
        if (typeof state === "string") badges.push({ label: `${gate}:${state}`, tone: gateTone(state) });
      }
      if (typeof s.behind === "number" && s.behind > 0) badges.push({ label: `behind ${s.behind}`, tone: "warning" });
      const summary = joinParts([
        asString(s.title),
        shortRef(asString(s.target)) ? `-> ${shortRef(asString(s.target))}` : undefined,
      ]);
      return { ...(target ? { target } : {}), ...(summary ? { summary } : {}), badges };
    }
    if (s.kind === "akuma") {
      const life = asString(s.life);
      if (life)
        badges.push({ label: life, tone: life === "running" ? "accent" : life === "idle" ? "success" : "muted" });
      if (asString(s.turn)) badges.push({ label: asString(s.turn)!, tone: "muted" });
      if (typeof s.pending === "number" && s.pending > 0)
        badges.push({ label: `${s.pending} queued`, tone: "warning" });
      const raw = asString(s.answer) ?? asString(s.contract);
      return { ...(target ? { target } : {}), ...(raw ? { summary: clip(singleLine(raw), 88) } : {}), badges };
    }
    return { ...(target ? { target } : {}), badges };
  }
  if (verb === "bind") {
    const branch = shortRef(asString(s.target));
    if (branch) badges.push({ label: `-> ${branch}`, tone: "accent" });
    const overlaps = asStrings(s.overlaps);
    if (overlaps.length > 0) badges.push({ label: `${overlaps.length} overlap`, tone: "warning" });
    const target = asString(s.contractId);
    const worktreePath = asString(s.worktreePath);
    return {
      ...(target ? { target } : {}),
      ...(worktreePath ? { summary: worktreePath } : {}),
      badges,
    };
  }
  if (verb === "spawn") {
    const kind = asString(s.kind);
    const turn = asString(s.turn);
    if (kind === "failed") badges.push({ label: "failed", tone: "error" });
    else if (turn) badges.push({ label: turn, tone: "muted" });
    const target = asString(s.akumaId);
    const detail = asString(s.detail);
    return {
      ...(target ? { target } : {}),
      ...(detail ? { summary: singleLine(detail) } : {}),
      badges,
    };
  }
  if (verb === "fork") {
    const child = asString(s.childAkumaId);
    const parent = asString(s.parentAkumaId);
    return {
      ...(child ? { target: child } : {}),
      ...(parent ? { summary: `from ${parent}` } : {}),
      badges: [{ label: "forked", tone: "success" }],
    };
  }
  if (verb === "debt.add") {
    const id = asString(s.id);
    return { ...(id ? { target: id } : {}), badges: [{ label: "open", tone: "accent" }] };
  }
  return { badges };
}

/** Build compact display details carried alongside every Pi tool result. */
export function buildKeiyakuToolDetails(
  verb: ModelToolVerb,
  args: Record<string, unknown> | undefined,
  result: ToolResultLike,
  disposition: string,
): KeiyakuToolDetails {
  const archetype = archetypeForVerb(verb);
  const isError = result.isError === true || ERROR_DISPOSITIONS.has(disposition);
  const structured = summarizeStructured(verb, asRecord(result.structuredContent));
  const target = structured.target ?? targetFromArgs(verb, args);
  const badges: KeiyakuBadge[] = [];
  if (isError || WARN_DISPOSITIONS.has(disposition)) {
    badges.push({ label: disposition, tone: isError ? "error" : "warning" });
  }
  for (const badge of structured.badges) {
    if (!badges.some((b) => b.label === badge.label)) badges.push(badge);
  }
  if (verb === "review" && !isError && asString(args?.verdict)) {
    badges.push({ label: asString(args?.verdict)!, tone: gateTone(asString(args?.verdict)!) });
  }
  const preview = structured.preview?.slice(0, 3);
  return {
    disposition,
    verb,
    archetype,
    ...(target ? { target } : {}),
    ...(structured.summary ? { summary: structured.summary } : {}),
    ...(badges.length > 0 ? { badges: badges.slice(0, 4) } : {}),
    ...(preview && preview.length > 0 ? { preview } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

const ARCHETYPE_GLYPH: Record<KeiyakuArchetype, string> = { dispatch: "▸", gate: "◆", observe: "◎", debt: "◇" };
const ARCHETYPE_TONE: Record<KeiyakuArchetype, KeiyakuTone> = {
  dispatch: "accent",
  gate: "warning",
  observe: "muted",
  debt: "accent",
};
const componentOf = (renderLines: (width: number) => string[]): RenderComponent => ({
  invalidate() {},
  render: (width) => renderLines(Math.max(20, width)),
});

/** Render a compact header line for a Keiyaku tool invocation in Pi TUI. */
export function renderKeiyakuCall(
  verb: ModelToolVerb,
  args: Record<string, unknown> | undefined,
  theme: Theme,
): RenderComponent {
  const archetype = archetypeForVerb(verb);
  const target = targetFromArgs(verb, args);
  const qualifier = callQualifier(verb, args);
  return componentOf((width) => {
    const title = `${theme.fg(ARCHETYPE_TONE[archetype], ARCHETYPE_GLYPH[archetype])} ${theme.fg("toolTitle", theme.bold(`keiyaku ${verb}`))}`;
    const rest = [
      target ? theme.fg("accent", clip(target, Math.max(16, Math.floor(width * 0.45)))) : undefined,
      qualifier ? theme.fg("muted", clip(qualifier, Math.max(16, Math.floor(width * 0.45)))) : undefined,
    ].filter((p): p is string => Boolean(p));
    return [rest.length === 0 ? title : `${title} ${rest.join(theme.fg("dim", " · "))}`];
  });
}

/** Render a Keiyaku tool result in Pi TUI, adapting to collapsed, expanded, and partial states. */
export function renderKeiyakuResult(
  verb: ModelToolVerb,
  result: ToolResultLike,
  options: ToolRenderResultOptions,
  theme: Theme,
): RenderComponent {
  if (options.isPartial) {
    const archetype = archetypeForVerb(verb);
    return componentOf(() => [
      `${theme.fg(ARCHETYPE_TONE[archetype], ARCHETYPE_GLYPH[archetype])} ${theme.fg("toolTitle", `keiyaku ${verb}`)} ${theme.fg("muted", "running…")}`,
    ]);
  }
  const rawDetails = asRecord(result.details);
  const details: KeiyakuToolDetails =
    rawDetails && typeof rawDetails.verb === "string" && typeof rawDetails.archetype === "string"
      ? (rawDetails as unknown as KeiyakuToolDetails)
      : buildKeiyakuToolDetails(
          verb,
          undefined,
          result,
          asString(rawDetails?.disposition) ?? (result.isError ? "failed" : "ok"),
        );
  const rawText = extractResultText(result);
  return componentOf((width) => {
    const badges = details.badges?.map((b) => theme.fg(b.tone, `[${b.label}]`)).join(" ") ?? "";
    const head = [
      `${theme.fg(details.isError ? "error" : ARCHETYPE_TONE[details.archetype], ARCHETYPE_GLYPH[details.archetype])} ${theme.fg("toolTitle", theme.bold(details.verb))}`,
      details.target ? theme.fg("accent", clip(details.target, Math.max(16, Math.floor(width * 0.4)))) : undefined,
      badges || undefined,
    ]
      .filter((p): p is string => Boolean(p))
      .join(" ");
    const lines = [head];
    if (options.expanded) {
      if (rawText.length > 0) {
        const rawLines = rawText.split(/\r?\n/u);
        for (const l of rawLines.slice(0, 40))
          lines.push(theme.fg("toolOutput", `  ${clip(l.replaceAll("\t", "  "), Math.max(16, width - 2))}`));
        if (rawLines.length > 40) lines.push(theme.fg("dim", `  … ${rawLines.length - 40} more lines`));
      }
      return lines;
    }
    const fallbackLine = rawText
      .split(/\r?\n/u)
      .map(singleLine)
      .find((l) => l.length > 0 && l !== details.disposition);
    const summary = details.summary ?? (fallbackLine ? clip(fallbackLine, 100) : undefined);
    if (summary)
      lines.push(theme.fg(details.isError ? "error" : "muted", `  ${clip(summary, Math.max(16, width - 2))}`));
    for (const extra of (details.preview ?? []).slice(1, 3)) {
      lines.push(theme.fg("dim", `  ${clip(singleLine(extra), Math.max(16, width - 2))}`));
    }
    return lines;
  });
}
