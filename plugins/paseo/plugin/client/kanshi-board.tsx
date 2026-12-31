import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { fontWeights, withAlpha } from "@astrosheep/paseo-ui/theme";
import type {
  KanshiAkumaRowData,
  KanshiBoardData,
  KanshiContractNeedData,
  KanshiContractRowData,
  KanshiDebtRowData,
  KanshiGateData,
} from "../shared/kanshi-rpc.js";
import {
  CopyableId,
  flexText,
  hairlineWidth,
  MARK_GAP,
  Pill,
  ROW_CONTENT_INSET,
  rowChrome,
  SectionHeader,
  SmallButton,
  StatusMark,
  topRule,
  type Palette,
} from "./palette.js";

function shortOwnId(id: string): string {
  const match = /^(kei|debt)\/(.+)-([0-9a-f]{4})$/u.exec(id);
  if (!match) return id;
  return `${match[1]}/…${match[3]}`;
}

function shortRefId(id: string): string {
  const stripped = id.replace(/^kei\//u, "");
  const match = /^(.+)-([0-9a-f]{4})$/u.exec(stripped);
  if (!match) return stripped;
  const stem = match[1]!;
  const hex = match[2]!;
  if (stem.length <= 14) return `${stem}-${hex}`;
  const parts = stem.split("-");
  let prefix = parts[0]!;
  if (parts.length > 1 && prefix.length + 1 + parts[1]!.length <= 14) {
    prefix = `${prefix}-${parts[1]!}`;
  } else if (prefix.length > 14) {
    prefix = prefix.slice(0, 14);
  }
  return `${prefix}…${hex}`;
}

function GatePill({ gate, p }: { gate: KanshiGateData; p: Palette }) {
  const { box } = gate;
  const color = box === "x" ? p.success : box === "!" ? p.vermilion : box === "~" || box === "?" ? p.warning : p.muted;
  const prefix = box === "x" ? "✓" : box === " " ? "○" : box;
  const detail = gate.detail?.replace(/\s+ago$/u, "");
  return <Pill p={p} color={color} outlined={box === " "} label={`${prefix} ${gate.label}${detail ? ` ${detail}` : ""}`} />;
}

function NeedsPill({ need, p }: { need: KanshiContractNeedData; p: Palette }) {
  const state = need.state !== "active" ? ` (${need.state})` : "";
  return (
    <Pill p={p} color={p.warning}>
      <CopyableId value={need.id} label={`needs ${shortRefId(need.id)}${state}`} tone="warning" p={p} />
    </Pill>
  );
}

const metaChrome = { ...rowChrome(5), flexWrap: "wrap" } as const;
const insetMeta = { ...metaChrome, paddingLeft: ROW_CONTENT_INSET };

function MetaFact({ children, p, separated, shrink }: { children: ReactNode; p: Palette; separated: boolean; shrink?: boolean }) {
  return (
    <View style={{ ...rowChrome(5), ...(shrink ? { flexShrink: 1, minWidth: 0 } : {}) }}>
      {separated ? <Text style={{ ...p.monoSmall, color: p.faint }}>·</Text> : null}
      {children}
    </View>
  );
}

function RowTitle({ title, kind, clamp, p }: { title: string; kind: "contract" | "debt"; clamp: boolean; p: Palette }) {
  const [expanded, setExpanded] = useState(false);
  const style = { ...p.ui, color: p.ink, ...(kind === "contract" ? { fontWeight: fontWeights.medium } : {}) };
  if (!clamp || title.length <= (kind === "contract" ? 90 : 88)) {
    return <Text selectable style={{ ...style, ...flexText }}>{title}</Text>;
  }
  return (
    <SmallButton label={`${expanded ? "Collapse" : "Expand"} ${kind} title`} onPress={() => setExpanded((v) => !v)}
      style={flexText} hitSlop={null} pressedOpacity={0.72}>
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

function ContractRowView({ row, p, ruled, compact, clampTitles }: TitleRowProps<KanshiContractRowData>) {
  const hasDiff = row.diffStat !== undefined && (row.diffStat.insertions > 0 || row.diffStat.deletions > 0);
  const hasFooter = Boolean(row.id) || row.akumas.length > 0 || hasDiff || Boolean(row.activityAge);

  return (
    <View style={{ ...topRule(p, ruled), paddingVertical: compact ? 6.5 : 8.5, gap: compact ? 5 : 6 }}>
      <View style={rowChrome(MARK_GAP, "flex-start")}>
        <StatusMark mark={row.mark} p={p} />
        <RowTitle title={row.title} p={p} kind="contract" clamp={clampTitles} />
      </View>
      <View style={{ ...insetMeta, gap: 4.5 }}>
        {row.gates.map((gate, i) => (
          <GatePill key={`${gate.label}-${i}`} gate={gate} p={p} />
        ))}
        {row.needs.map((need) => (
          <NeedsPill key={need.id} need={need} p={p} />
        ))}
      </View>

      {hasFooter ? (
        <View style={{ ...rowChrome(8), paddingLeft: ROW_CONTENT_INSET, justifyContent: "space-between" }}>
          <View style={{ ...metaChrome, ...flexText }}>
            {row.akumas.map((link, i) => {
              const faulted = link.life !== undefined && link.life !== "running";
              const color = !faulted ? p.subject : link.life === "hung" ? p.warning : p.vermilion;
              return (
                <MetaFact key={`${link.label}-${i}`} separated={i > 0} p={p}>
                  <Text style={{ ...p.monoSmall, fontWeight: faulted ? fontWeights.semibold : fontWeights.medium, color }}>
                    {faulted ? `${link.label} (${link.life})` : link.label}
                  </Text>
                </MetaFact>
              );
            })}
            {row.id ? (
              <MetaFact p={p} separated={row.akumas.length > 0} shrink>
                <CopyableId value={row.id} label={compact ? shortOwnId(row.id) : undefined} p={p} />
              </MetaFact>
            ) : null}
          </View>
          {hasDiff || row.activityAge ? (
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexShrink: 0 }}>
              {hasDiff && row.diffStat ? (
                <Text selectable style={p.monoSmall}>
                  <Text style={{ color: p.success }}>+{row.diffStat.insertions}</Text>{" "}
                  <Text style={{ color: p.vermilion }}>-{row.diffStat.deletions}</Text>
                </Text>
              ) : null}
              {row.activityAge ? <Text style={{ ...p.monoSmall, color: p.faint }}>{row.activityAge}</Text> : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function AkumaRowView({ row, p, ruled, compact, onOpenAgent }: RowChromeProps & {
  row: KanshiAkumaRowData; onOpenAgent?: ((agentId: string) => void) | undefined;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const isRunning = row.life === "running";
  const headColor = isRunning ? p.ink : p.subject;
  const turn = row.facts[0]?.startsWith("turn/") ? row.facts[0] : undefined;
  const rightFacts = turn ? row.facts.slice(1) : row.facts;
  const rightTone = isRunning ? p.muted : row.life === "hung" ? p.warning : p.vermilion;

  const showId = Boolean(row.id && row.id !== row.primary);
  const afterAliases = showId || row.otherAliases.length > 0;
  const activityChrome = { marginLeft: ROW_CONTENT_INSET, borderLeftWidth: 2, borderRadius: 4, paddingHorizontal: 8, paddingVertical: 5 };

  return (
    <View style={{ ...topRule(p, ruled), paddingVertical: isRunning ? (compact ? 7 : 8.5) : (compact ? 5.5 : 6.5), gap: isRunning ? 5 : 3.5 }}>
      <View style={{ ...rowChrome(8, "flex-start"), justifyContent: "space-between" }}>
        <View style={{ ...rowChrome(MARK_GAP), ...flexText }}>
          <StatusMark mark={row.mark} p={p} />
          <View style={{ ...rowChrome(6, "baseline"), ...flexText, flexWrap: "wrap" }}>
            <Text selectable style={{ ...p.ui, fontWeight: isRunning ? fontWeights.semibold : fontWeights.medium, color: headColor }}>
              {row.primary}
            </Text>
            {turn ? <Text style={{ ...p.monoSmall, color: p.faint }}>{turn}</Text> : null}
            {row.pendingCount > 0 ? <Pill kind="pending" p={p} color={p.warning} label={`${row.pendingCount} pending`} /> : null}
            {row.watching ? <Pill kind="watching" p={p} color={p.success} label={row.watching} /> : null}
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1, paddingTop: 2 }}>
          {rightFacts.length > 0 ? (
            <Text numberOfLines={1} style={{ ...p.monoSmall, color: rightTone, flexShrink: 1 }}>
              {rightFacts.join(" · ")}
            </Text>
          ) : null}
          {row.mirrorAgentId && onOpenAgent ? (
            <SmallButton label={`Open ${row.primary}`} onPress={() => onOpenAgent(row.mirrorAgentId!)}
              style={{ ...rowChrome(2), paddingHorizontal: 4, paddingVertical: 1, borderRadius: 3, borderWidth: hairlineWidth, borderColor: p.edge }}>
              <Icon name="ArrowUpRight" size={10} color={p.muted} />
            </SmallButton>
          ) : null}
        </View>
      </View>

      {row.awaitingApproval && row.awaitingApproval.length > 0 ? (
        <View style={{ ...activityChrome, backgroundColor: withAlpha(p.warning, p.dark ? 0.08 : 0.06), borderLeftColor: p.warning, gap: 2 }}>
          <Text style={{ ...p.monoSmall, fontWeight: fontWeights.semibold, color: p.warning }}>approval needed</Text>
          {row.awaitingApproval.map((line, i) => (
            <Text key={i} selectable numberOfLines={2} style={{ ...p.monoSmall, color: p.subject }}>
              {line}
            </Text>
          ))}
        </View>
      ) : row.preview ? (
        <SmallButton label={previewOpen ? "Collapse activity preview" : "Expand activity preview"}
          onPress={() => setPreviewOpen((v) => !v)} hitSlop={null} pressedOpacity={0.78}
          style={{ ...activityChrome, backgroundColor: p.subtleSurface, borderLeftColor: isRunning ? withAlpha(p.success, p.dark ? 0.5 : 0.42) : p.divider }}>
          <Text
            numberOfLines={previewOpen ? undefined : 2}
            style={{ ...(row.previewIsCommand ? p.monoSmall : p.uiSmall), color: p.subject }}
          >
            {row.preview}
          </Text>
        </SmallButton>
      ) : null}

      {row.warnings.map((warning, i) => (
        <Text key={i} selectable style={{ ...p.monoSmall, color: p.vermilion, paddingLeft: ROW_CONTENT_INSET }}>
          ! {warning}
        </Text>
      ))}

      {afterAliases || row.contract || row.parent ? (
        <View style={insetMeta}>
          {showId && row.id ? <CopyableId value={row.id} p={p} /> : null}
          {row.otherAliases.map((extra, i) => (
            <MetaFact key={extra} p={p} separated={showId || i > 0}>
              <Text style={{ ...p.monoSmall, color: p.faint }}>{extra}</Text>
            </MetaFact>
          ))}
          {row.contract ? (
            <MetaFact p={p} separated={afterAliases} shrink>
              <CopyableId value={row.contract} label={compact ? shortRefId(row.contract) : undefined} p={p} />
            </MetaFact>
          ) : null}
          {row.parent ? (
            <MetaFact p={p} separated={afterAliases || Boolean(row.contract)}>
              <Text style={{ ...p.monoSmall, color: p.faint }}>by {row.parent}</Text>
            </MetaFact>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function DebtRowView({ row, p, ruled, compact, clampTitles }: TitleRowProps<KanshiDebtRowData>) {
  const blocked = row.disposition === "blocked";
  const priorityColor = row.priority === 0 ? p.vermilion : row.priority === 1 ? p.warning : p.faint;
  return (
    <View style={{ ...topRule(p, ruled), paddingVertical: compact ? 5.5 : 7, gap: 3.5 }}>
      <View style={rowChrome(MARK_GAP, "flex-start")}>
        <StatusMark mark={row.mark} p={p} />
        <Pill p={p} kind="priority" color={priorityColor} outlined={!(row.priority <= 1)} label={`P${row.priority}`} />
        <RowTitle title={row.title} p={p} kind="debt" clamp={clampTitles} />
      </View>
      {row.id || blocked || row.contract ? (
        <View style={insetMeta}>
          {row.id ? <CopyableId value={row.id} label={compact ? shortOwnId(row.id) : undefined} p={p} /> : null}
          {blocked ? (
            <MetaFact p={p} separated={Boolean(row.id)}>
              <Text style={{ ...p.monoSmall, color: p.warning }}>blocked</Text>
            </MetaFact>
          ) : null}
          {row.contract ? (
            <MetaFact p={p} separated={Boolean(row.id) || blocked} shrink>
              {row.contract.startsWith("kei/") ? (
                <CopyableId value={row.contract} label={compact ? shortRefId(row.contract) : undefined} p={p} tone="muted" />
              ) : (
                <Text style={{ ...p.monoSmall, color: p.muted }}>{row.contract}</Text>
              )}
            </MetaFact>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function sectionCountLabel(shown: number, total?: number, more?: boolean, skipped?: number): string | undefined {
  const count = total ?? shown;
  if (count === 0) return undefined;
  const suffix = total === undefined && more ? "+" : "";
  return `${count}${suffix}${skipped !== undefined ? " readable" : ""}`;
}

function moreFooter(shown: number, total?: number): string {
  return total !== undefined && total > shown ? `… ${total - shown} more` : "…";
}

type SectionName = "contracts" | "akumas" | "debts";
export type KanshiBoardFilter = "all" | SectionName;

const sections = ["contracts", "akumas", "debts"] as const;
const sectionLabels = { contracts: "CONTRACTS", akumas: "AKUMA", debts: "DEBTS" };

function SectionFrame({ name, section, p, header, first, shown, footer, children }: {
  name: SectionName;
  section: KanshiBoardData[SectionName];
  p: Palette;
  header: boolean;
  first: boolean;
  shown: number;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const unavailable = section.status === "unavailable";
  const more = "more" in section && section.more;
  const count = name === "contracts" ? section.total || section.rows.length : section.total;
  const countText = [
    sectionCountLabel(section.rows.length, count, more, section.skipped),
    "dispatchPartial" in section && section.dispatchPartial !== undefined ? "Dispatch partial" : undefined,
  ].filter(Boolean).join(" · ");
  return (
    <View>
      {header ? (
        <SectionHeader p={p} rule style={{ paddingTop: first ? 2 : 14, paddingBottom: 4 }} trailing={unavailable || countText ? (
          <Text style={{ ...p.monoSmall, color: unavailable ? p.vermilion : p.faint }}>{unavailable ? "unavailable" : countText}</Text>
        ) : null}>
          <Text style={{ ...p.monoSmall, fontWeight: fontWeights.semibold, letterSpacing: 0.7, color: unavailable ? p.vermilion : p.muted }}>
            {sectionLabels[name]}
          </Text>
        </SectionHeader>
      ) : null}
      {section.diagnostic ? (
        <Text selectable style={{ ...p.monoSmall, color: p.vermilion, paddingVertical: 4 }}>! {section.diagnostic}</Text>
      ) : null}
      {children}
      {section.skipped !== undefined ? (
        <Text style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 4 }}>
          ! {section.skipped}{name === "contracts" ? (section.skipped === 1 ? " journal" : " journals") : ""} skipped
        </Text>
      ) : null}
      {section.warnings.map((warning, index) => (
        <Text key={index} selectable style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 3 }}>! {warning}</Text>
      ))}
      {footer ?? (more ? (
        <Text style={{ ...p.monoSmall, color: p.faint, paddingTop: 4, paddingLeft: ROW_CONTENT_INSET }}>
          {moreFooter(shown, section.total)}
        </Text>
      ) : null)}
    </View>
  );
}

export function KanshiBoardView({
  board,
  p,
  compact = false,
  filter = "all",
  clampTitles = false,
  debtPreviewLimit,
  onShowAllDebts,
  onOpenAgent,
}: {
  board: KanshiBoardData;
  p: Palette;
  compact?: boolean;
  filter?: KanshiBoardFilter;
  clampTitles?: boolean;
  debtPreviewLimit?: number;
  onShowAllDebts?: () => void;
  onOpenAgent?: ((agentId: string) => void) | undefined;
}) {
  const visible = sections.filter((name) => {
    const section = board[name];
    return (filter === "all" || filter === name) && (section.status === "unavailable" ||
      section.rows.length > 0 || section.warnings.length > 0 || section.skipped !== undefined);
  });
  if (!visible.length) {
    return (
      <View style={{ paddingVertical: 14, flexDirection: "row", alignItems: "center", gap: MARK_GAP }}>
        <StatusMark mark="○" p={p} />
        <Text style={{ ...p.monoSmall, color: p.faint }}>world empty</Text>
      </View>
    );
  }

  const running = board.akumas.rows.filter((row) => row.life === "running");
  const other = board.akumas.rows.filter((row) => row.life !== "running");
  const renderAkumas = (rows: KanshiAkumaRowData[], prefix: string) => rows.map((row, index) => (
    <AkumaRowView key={row.id || `${prefix}-${index}`} row={row} p={p} ruled={index > 0} compact={compact} onOpenAgent={onOpenAgent} />
  ));
  const debts = board.debts.rows;
  const shown = filter === "all" && debtPreviewLimit !== undefined && debts.length > debtPreviewLimit
    ? debts.slice(0, debtPreviewLimit) : debts;
  const totalDebts = board.debts.total ?? debts.length;
  const debtFooter = shown.length < debts.length && onShowAllDebts ? (
    <SmallButton label={`View all ${totalDebts} debts`} onPress={onShowAllDebts}
      style={{ ...rowChrome(4), paddingTop: 6, paddingLeft: ROW_CONTENT_INSET }}>
      <Text style={{ ...p.monoSmall, color: p.muted }}>View all {totalDebts} debts</Text>
      <Icon name="ChevronRight" size={11} color={p.faint} />
    </SmallButton>
  ) : undefined;

  return (
    <View>
      {visible.map((name, index) => (
        <SectionFrame key={name} name={name} section={board[name]} p={p} header={filter === "all"} first={index === 0}
          shown={name === "debts" ? shown.length : board[name].rows.length} footer={name === "debts" ? debtFooter : undefined}>
          {name === "contracts" ? board.contracts.rows.map((row, i) => (
            <ContractRowView key={row.id || `c-${i}`} row={row} p={p} ruled={i > 0} compact={compact} clampTitles={clampTitles} />
          )) : name === "debts" ? shown.map((row, i) => (
            <DebtRowView key={row.id || `d-${i}`} row={row} p={p} ruled={i > 0} compact={compact} clampTitles={clampTitles} />
          )) : running.length && other.length ? (
            <>
              {renderAkumas(running, "ar")}
              <SectionHeader p={p} rule style={{ gap: 6, paddingTop: 6, paddingBottom: 2 }}>
                <Text style={{ ...p.monoSmall, color: p.faint, letterSpacing: 0.4 }}>attention · {other.length}</Text>
              </SectionHeader>
              {renderAkumas(other, "ao")}
            </>
          ) : renderAkumas(board.akumas.rows, "a")}
        </SectionFrame>
      ))}
    </View>
  );
}
