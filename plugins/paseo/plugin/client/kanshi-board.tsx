import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { fontWeights } from "@astrosheep/paseo-ui/theme";
import type {
  KanshiAkumaRowData,
  KanshiBoardData,
  KanshiContractRowData,
  KanshiDebtRowData,
  KanshiGateData,
} from "../shared/kanshi-rpc.js";
import { CopyableId, flexText, rowChrome, SmallButton, type Palette } from "./palette.js";

const MARK_COLUMN = 17;
const ROW_GAP = 11;
const ROW_CONTENT_INSET = MARK_COLUMN + ROW_GAP;
const footnote = { paddingTop: 4, paddingLeft: ROW_CONTENT_INSET };
const metaChrome = { ...rowChrome(12, "baseline"), flexWrap: "wrap", rowGap: 3 } as const;
const column = { width: MARK_COLUMN, alignItems: "center", flexShrink: 0 } as const;

function shortId(id: string): string {
  const match = /^(kei|debt)\/.+-([0-9a-f]{4})$/u.exec(id);
  return match ? `${match[1]}/…${match[2]}` : id;
}

type StampTone = "ink" | "red" | "warn" | "faint";
type StampFace = "outline" | "solid" | "double" | "dashed";

function Stamp({ char, size, tone, face = "outline", p }: {
  char: string; size: 13 | 15 | 17; tone: StampTone; face?: StampFace; p: Palette;
}) {
  const color = p[tone];
  const solid = face === "solid";
  const double = face === "double";
  const inset = size === 17 ? 1.25 : 1;
  const chip = size === 13;
  return (
    <View style={{
      width: size, height: size, borderRadius: chip ? 1 : 1.5, alignItems: "center", justifyContent: "center", flexShrink: 0,
      borderWidth: solid ? 0 : double ? 1 : 0.75, borderColor: color,
      borderStyle: face === "dashed" ? "dashed" : "solid", backgroundColor: solid ? color : undefined,
      transform: tone === "red" ? [{ rotate: chip ? "-6deg" : "-5deg" }] : undefined,
    }}>
      {double ? <View style={{ position: "absolute", top: inset, left: inset, right: inset, bottom: inset, borderWidth: 0.5, borderColor: color }} /> : null}
      <Text style={{ ...p.mincho, fontSize: size === 17 ? 10.5 : chip ? 9 : 9.5, lineHeight: size - 3,
        includeFontPadding: false, color: solid ? p.surface0 : color }}>{char}</Text>
    </View>
  );
}

function rowStampTone(mark: string, life?: string): StampTone {
  if (life === "running") return "ink";
  if (mark === "×" || mark === "✗" || mark === "!" || life === "hung" || life === "stranded" ||
      life === "untidy" || life === "failed" || life === "killed") return "red";
  if (mark === "?" || mark === "‖") return "warn";
  return mark === "○" || life === "asleep" || life === "idle" ? "faint" : "ink";
}

function RowStamp({ row, p }: { row: KanshiContractRowData | KanshiAkumaRowData; p: Palette }) {
  const akuma = "life" in row;
  const mark = !akuma && row.delivered && row.mark === "○" ? "●" : row.mark;
  const tone = rowStampTone(mark, akuma ? row.life : undefined);
  const face = tone === "red" ? "double" : tone === "faint" ? "dashed" : akuma && row.life === "running" ? "solid" : "outline";
  return <View style={{ ...column, marginTop: 1 }}><Stamp char={akuma ? "悪" : "契"} size={akuma ? 15 : 17} tone={tone} face={face} p={p} /></View>;
}

const gateStamps = {
  x: { char: "済", tone: "ink", state: "satisfied" },
  "!": { char: "否", tone: "red", state: "unsatisfied" },
  " ": { char: "未", tone: "faint", state: "missing" },
  "~": { char: "旧", tone: "warn", state: "stale" },
  "?": { char: "？", tone: "warn", state: "pending" },
} as const;

function GateStamp({ gate, p }: { gate: KanshiGateData; p: Palette }) {
  const { char, tone, state } = gateStamps[gate.box];
  const label = gate.label === "review" || gate.label === "reviewed" ? "審"
    : gate.label === "verify" || gate.label === "verified" ? "験" : undefined;
  const detail = gate.detail?.replace(/\s+ago$/u, "");
  return (
    <View accessible accessibilityLabel={[gate.label, state, gate.detail].filter(Boolean).join(", ")}
      style={{ ...rowChrome(4), maxWidth: "100%" }}>
      <Text style={{ ...(label ? p.mincho : p.ledgerMono), fontSize: 10, color: tone === "faint" ? p.muted : p[tone], flexShrink: 1 }}>
        {label ?? gate.label}
      </Text>
      <Stamp char={char} tone={tone} size={13} p={p} face={gate.box === "x" ? "solid" : "outline"} />
      {detail && detail.length <= 16 ? <Text style={{ ...p.ledgerMono, color: p.faint }}>{detail}</Text> : null}
    </View>
  );
}

function RowTitle({ title, kind, clamp, p, dim }: {
  title: string; kind: "contract" | "debt"; clamp: boolean; p: Palette; dim?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const contract = kind === "contract";
  const style = { ...p.ui, fontSize: contract ? 13 : 12.5, lineHeight: 18,
    fontWeight: contract ? fontWeights.medium : fontWeights.regular, color: dim ? p.muted : contract ? p.ink : p.sub };
  if (!clamp || title.length <= (contract ? 90 : 88)) return <Text selectable style={style}>{title}</Text>;
  return (
    <SmallButton label={`${expanded ? "Collapse" : "Expand"} ${kind} title`} onPress={() => setExpanded((v) => !v)}
      style={{}} hitSlop={null} pressedOpacity={0.72}>
      <Text numberOfLines={expanded ? undefined : 2} style={style}>{title}</Text>
    </SmallButton>
  );
}

interface RowChromeProps {
  p: Palette;
  ruled: boolean;
  compact: boolean;
}
type TitleRowProps<T> = RowChromeProps & { row: T; clampTitles: boolean };

function ledgerRow(p: Palette, ruled: boolean, compact: boolean) {
  return { ...rowChrome(ROW_GAP, "flex-start"), paddingVertical: compact ? 7 : 10.5,
    borderTopWidth: ruled ? 0.5 : 0, borderTopColor: p.hair };
}

function ContractRowView({ row, p, ruled, compact, clampTitles }: TitleRowProps<KanshiContractRowData>) {
  const diff = row.diffStat;
  const meta = { ...p.ledgerMono, color: p.faint };
  return (
    <View style={ledgerRow(p, ruled, compact)}>
      <RowStamp row={row} p={p} />
      <View style={{ ...flexText, gap: 5 }}>
        <RowTitle title={row.title} p={p} kind="contract" clamp={clampTitles} dim={!row.delivered && row.mark === "○"} />
        {row.gates.length || row.needs.length ? (
          <View style={metaChrome}>
            {row.gates.map((gate, i) => <GateStamp key={`${gate.label}-${i}`} gate={gate} p={p} />)}
            {row.needs.map(({ id, state }) => (
              <CopyableId key={id} value={id} label={`needs ${shortId(id)}${state === "active" ? "" : ` (${state})`}`} tone="warn" p={p} />
            ))}
          </View>
        ) : null}
        {row.id || diff?.insertions || diff?.deletions || row.akumas.length || row.activityAge ? (
          <View style={metaChrome}>
            {row.id ? <CopyableId value={row.id} label={shortId(row.id)} p={p} /> : null}
            {diff && (diff.insertions || diff.deletions) ? <Text selectable style={meta}>+{diff.insertions} −{diff.deletions}</Text> : null}
            {row.akumas.map(({ label, life }, i) => {
              const faulted = life !== undefined && life !== "running";
              const tone = rowStampTone("", life);
              return (
                <Text key={`${label}-${i}`} style={{ ...meta, color: tone === "red" ? p.red : p.sub, fontWeight: fontWeights.medium }}>
                  {faulted ? `${label} (${life})` : label}
                </Text>
              );
            })}
            {row.activityAge ? <Text style={meta}>{row.activityAge}</Text> : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function AkumaRowView({ row, p, ruled, compact, onOpenAgent }: RowChromeProps & {
  row: KanshiAkumaRowData; onOpenAgent?: ((agentId: string) => void) | undefined;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const isSettled = row.life === "asleep" || row.life === "killed" || row.life === "stillborn";
  const lifeLabel = row.life === "running" ? "稼働" : row.life === "asleep" ? "睡眠" : row.life === "hung" ? "停止" : undefined;
  const tone = rowStampTone(row.mark, row.life);
  const facts = row.facts[0] === row.life ? row.facts.slice(1) : row.facts;
  const showId = Boolean(row.id && row.id !== row.primary);
  const meta = { ...p.ledgerMono, color: p.faint };

  return (
    <View style={ledgerRow(p, ruled, compact)}>
      <RowStamp row={row} p={p} />
      <View style={{ ...flexText, gap: 5 }}>
        <View style={{ ...rowChrome(10, "baseline"), flexWrap: "wrap", rowGap: 3 }}>
          <Text selectable style={{ ...meta, fontSize: 11.5, fontWeight: fontWeights.medium, color: tone === "faint" ? p.muted : p.ink }}>
            {row.primary}
          </Text>
          <Text style={{ ...meta, ...(lifeLabel ? { ...p.mincho, fontSize: 10, letterSpacing: 1 } : {}), color: p[tone] }}>
            {lifeLabel ?? row.life}
          </Text>
          {facts.length ? <Text numberOfLines={1} style={{ ...meta, flexShrink: 1 }}>{facts.join(" · ")}</Text> : null}
          {row.pendingCount > 0 ? <Text style={{ ...meta, color: p.warn }}>{row.pendingCount} pending</Text> : null}
          {row.watching ? <Text style={{ ...meta, color: p.sub }}>{row.watching}</Text> : null}
        </View>
        {row.awaitingApproval && row.awaitingApproval.length > 0 ? (
          <View style={{ gap: 2 }}>
            <Text style={{ ...meta, fontWeight: fontWeights.semibold, color: p.warn }}>approval needed</Text>
            {row.awaitingApproval.map((line, i) => <Text key={i} selectable numberOfLines={2} style={meta}>{line}</Text>)}
          </View>
        ) : row.preview ? (
          <SmallButton label={previewOpen ? "Collapse activity preview" : "Expand activity preview"}
            onPress={() => setPreviewOpen((v) => !v)} hitSlop={null} pressedOpacity={0.78} style={{}}>
            <Text numberOfLines={previewOpen ? undefined : 1} style={meta}>{row.previewIsCommand ? "› " : ""}{row.preview}</Text>
          </SmallButton>
        ) : null}
        {row.warnings.map((warning, i) => <Text key={i} selectable style={{ ...meta, color: p.warn }}>! {warning}</Text>)}
        {!isSettled && (showId || row.otherAliases.length || row.contract || row.parent) ? (
          <View style={metaChrome}>
            {showId ? <CopyableId value={row.id} p={p} /> : null}
            {row.otherAliases.map((alias) => <Text key={alias} style={meta}>{alias}</Text>)}
            {row.contract ? <CopyableId value={row.contract} label={compact ? shortId(row.contract) : undefined} p={p} /> : null}
            {row.parent ? <Text style={meta}>by {row.parent}</Text> : null}
          </View>
        ) : null}
      </View>
      {row.mirrorAgentId && onOpenAgent ? (
        <SmallButton label={`Open ${row.primary}`} onPress={() => onOpenAgent(row.mirrorAgentId!)} style={{ padding: 3 }}>
          <Icon name="ArrowUpRight" size={10} color={p.faint} />
        </SmallButton>
      ) : null}
    </View>
  );
}

function DebtRowView({ row, p, ruled, compact, clampTitles }: TitleRowProps<KanshiDebtRowData>) {
  const blocked = row.disposition === "blocked";
  const meta = { ...p.ledgerMono, color: p.faint };
  return (
    <View style={{ ...ledgerRow(p, ruled, compact), alignItems: "baseline" }}>
      <Text style={{ ...meta, width: MARK_COLUMN, textAlign: "center", fontSize: 10, fontWeight: fontWeights.medium, color: p.muted }}>
        P{row.priority}
      </Text>
      <View style={{ ...flexText, gap: 5 }}>
        <RowTitle title={row.title} p={p} kind="debt" clamp={clampTitles} />
        {row.id || row.contract ? (
          <View style={metaChrome}>
            {row.id ? <CopyableId value={row.id} label={compact ? shortId(row.id) : undefined} p={p} /> : null}
            {row.contract?.startsWith("kei/") ? (
              <CopyableId value={row.contract} label={compact ? shortId(row.contract) : undefined} p={p} tone="muted" />
            ) : row.contract ? <Text style={{ ...meta, color: p.muted }}>{row.contract}</Text> : null}
          </View>
        ) : null}
      </View>
      <Text style={{ ...meta, color: blocked ? p.warn : p.faint }}>{row.disposition}</Text>
    </View>
  );
}

const sections = ["contracts", "akumas", "debts"] as const;
type SectionName = typeof sections[number];
export type KanshiBoardFilter = "all" | SectionName;
const sectionLabels = { contracts: ["契約", "CONTRACTS"], akumas: ["悪魔", "AKUMA"], debts: ["債務", "DEBTS"] } as const;

function sectionCountLabel(name: SectionName, section: KanshiBoardData[SectionName]): string {
  const shown = section.rows.length;
  const total = (name === "contracts" ? section.total || undefined : section.total) ?? shown;
  const more = "more" in section && section.more;
  const count = total > 0 ? `${total}${section.total === undefined && more ? "+" : ""}${section.skipped !== undefined ? " readable" : ""}` : "";
  if (name === "akumas" && section.status === "ok" && !more && total === shown && section.skipped === undefined) {
    const running = section.rows.filter((row) => "life" in row && row.life === "running").length;
    const asleep = section.rows.filter((row) => "life" in row && row.life === "asleep").length;
    return `${running} 稼働 · ${asleep} 睡眠${running + asleep < total ? ` · ${total} total` : ""}`;
  }
  return "dispatchPartial" in section && section.dispatchPartial !== undefined
    ? [count, "Dispatch partial"].filter(Boolean).join(" · ") : count;
}

function SectionFrame({ name, section, p, header, shown, footer, children }: {
  name: SectionName; section: KanshiBoardData[SectionName]; p: Palette; header: boolean;
  shown: number; footer?: ReactNode; children: ReactNode;
}) {
  const unavailable = section.status === "unavailable";
  const [kanji, english] = sectionLabels[name];
  const meta = { ...p.ledgerMono, color: p.faint };
  return (
    <View>
      {header ? (
        <View accessibilityRole="header" style={{ ...rowChrome(9, "baseline"), marginTop: 20, paddingBottom: 6,
          borderBottomWidth: 0.75, borderBottomColor: p.rule }}>
          <Text style={{ ...p.mincho, fontSize: 12.5, letterSpacing: 4, color: p.ink }}>{kanji}</Text>
          <Text style={{ ...meta, fontWeight: fontWeights.medium, fontSize: 8.5, letterSpacing: 2.2 }}>{english}</Text>
          <Text style={{ ...meta, flex: 1, textAlign: "right", color: unavailable ? p.red : p.faint }}>
            {unavailable ? "unavailable" : sectionCountLabel(name, section)}
          </Text>
        </View>
      ) : null}
      {section.diagnostic ? <Text selectable style={{ ...meta, color: p.red, paddingVertical: 4 }}>! {section.diagnostic}</Text> : null}
      {children}
      {section.skipped !== undefined ? (
        <Text style={{ ...meta, color: p.warn, paddingTop: 4 }}>
          ! {section.skipped}{name === "contracts" ? (section.skipped === 1 ? " journal" : " journals") : ""} skipped
        </Text>
      ) : null}
      {section.warnings.map((warning, i) => <Text key={i} selectable style={{ ...meta, color: p.warn, paddingTop: 3 }}>! {warning}</Text>)}
      {footer ?? ("more" in section && section.more ? (
        <Text style={{ ...meta, ...footnote }}>{section.total !== undefined && section.total > shown ? `… ${section.total - shown} more` : "…"}</Text>
      ) : null)}
    </View>
  );
}

export function KanshiBoardView({ board, p, compact = false, filter = "all", clampTitles = false, debtPreviewLimit, onShowAllDebts, onOpenAgent }: {
  board: KanshiBoardData; p: Palette; compact?: boolean; filter?: KanshiBoardFilter; clampTitles?: boolean;
  debtPreviewLimit?: number; onShowAllDebts?: () => void; onOpenAgent?: ((agentId: string) => void) | undefined;
}) {
  const visible = sections.filter((name) => {
    const section = board[name];
    return (filter === "all" || filter === name) && (section.status === "unavailable" ||
      section.rows.length > 0 || section.warnings.length > 0 || section.skipped !== undefined);
  });
  if (!visible.length) return <Text style={{ ...p.ledgerMono, color: p.faint, paddingVertical: 14 }}>○ world empty</Text>;

  const debts = board.debts.rows;
  const shown = filter === "all" && debtPreviewLimit !== undefined && debts.length > debtPreviewLimit
    ? debts.slice(0, debtPreviewLimit) : debts;
  const totalDebts = board.debts.total ?? debts.length;
  const debtFooter = shown.length < debts.length && onShowAllDebts ? (
    <SmallButton label={`View all ${totalDebts} debts`} onPress={onShowAllDebts} style={{ ...rowChrome(4), ...footnote }}>
      <Text style={{ ...p.ledgerMono, color: p.muted }}>View all {totalDebts} debts</Text>
      <Icon name="ChevronRight" size={11} color={p.faint} />
    </SmallButton>
  ) : undefined;

  return (
    <View>
      {visible.map((name) => (
        <SectionFrame key={name} name={name} section={board[name]} p={p} header={filter === "all"}
          shown={name === "debts" ? shown.length : board[name].rows.length} footer={name === "debts" ? debtFooter : undefined}>
          {name === "contracts" ? board.contracts.rows.map((row, i) => (
            <ContractRowView key={row.id || `c-${i}`} row={row} p={p} ruled={i > 0} compact={compact} clampTitles={clampTitles} />
          )) : name === "debts" ? shown.map((row, i) => (
            <DebtRowView key={row.id || `d-${i}`} row={row} p={p} ruled={i > 0} compact={compact} clampTitles={clampTitles} />
          )) : board.akumas.rows.map((row, i) => (
            <AkumaRowView key={row.id || `a-${i}`} row={row} p={p} ruled={i > 0} compact={compact} onOpenAgent={onOpenAgent} />
          ))}
        </SectionFrame>
      ))}
    </View>
  );
}
