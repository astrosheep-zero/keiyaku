import { useState } from "react";
import { Pressable, Text, View } from "react-native";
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
  hairlineWidth,
  hitSlop,
  MARK_GAP,
  ROW_CONTENT_INSET,
  StatusMark,
  type Palette,
} from "./palette.js";

function SectionHeader({
  label,
  countText,
  tone = "normal",
  p,
  first = false,
}: {
  label: string;
  countText?: string | undefined;
  tone?: "normal" | "danger" | "muted";
  p: Palette;
  first?: boolean;
}) {
  const labelColor = tone === "danger" ? p.vermilion : tone === "muted" ? p.faint : p.muted;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: first ? 2 : 14, paddingBottom: 4 }}>
      <Text style={{ ...p.monoSmall, fontWeight: fontWeights.semibold, letterSpacing: 0.7, color: labelColor }}>
        {label}
      </Text>
      <View style={{ flex: 1, height: hairlineWidth, backgroundColor: p.divider }} />
      {countText ? (
        <Text style={{ ...p.monoSmall, color: tone === "danger" ? p.vermilion : p.faint }}>{countText}</Text>
      ) : null}
    </View>
  );
}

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
  const pending = gate.box === " ";
  const color =
    gate.box === "x"
      ? p.success
      : gate.box === "!"
        ? p.vermilion
        : gate.box === "~" || gate.box === "?"
          ? p.warning
          : p.muted;
  const prefix =
    gate.box === "x" ? "✓" : gate.box === "!" ? "!" : gate.box === "~" ? "~" : gate.box === "?" ? "?" : "○";
  const detail = gate.detail?.replace(/\s+ago$/u, "");
  return (
    <View
      style={{
        backgroundColor: pending ? "transparent" : withAlpha(color, p.dark ? 0.14 : 0.09),
        borderWidth: hairlineWidth,
        borderColor: pending ? p.edge : withAlpha(color, p.dark ? 0.34 : 0.28),
        borderRadius: 3.5,
        paddingHorizontal: 5.5,
        paddingVertical: 1,
      }}
    >
      <Text style={{ ...p.monoSmall, color: pending ? p.faint : color }}>
        {prefix} {gate.label}
        {detail ? ` ${detail}` : ""}
      </Text>
    </View>
  );
}

function NeedsPill({ need, p }: { need: KanshiContractNeedData; p: Palette }) {
  return (
    <View
      style={{
        backgroundColor: withAlpha(p.warning, p.dark ? 0.14 : 0.09),
        borderWidth: hairlineWidth,
        borderColor: withAlpha(p.warning, p.dark ? 0.34 : 0.28),
        borderRadius: 3.5,
        paddingHorizontal: 5.5,
        paddingVertical: 1,
      }}
    >
      <CopyableId
        value={need.id}
        label={`needs ${shortRefId(need.id)}${need.state !== "active" ? ` (${need.state})` : ""}`}
        tone="warning"
        p={p}
      />
    </View>
  );
}

function MetaDot({ p }: { p: Palette }) {
  return <Text style={{ ...p.monoSmall, color: p.faint }}>·</Text>;
}

function ContractRowView({
  row,
  p,
  ruled,
  compact,
  clampTitles,
}: {
  row: KanshiContractRowData;
  p: Palette;
  ruled: boolean;
  compact: boolean;
  clampTitles: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const canClamp = clampTitles && !expanded && row.title.length > 90;
  const hasDiff = row.diffStat !== undefined && (row.diffStat.insertions > 0 || row.diffStat.deletions > 0);
  const hasFooter = Boolean(row.id) || row.akumas.length > 0 || hasDiff || Boolean(row.activityAge);

  return (
    <View
      style={{
        paddingVertical: compact ? 6.5 : 8.5,
        gap: compact ? 5 : 6,
        borderTopWidth: ruled ? hairlineWidth : 0,
        borderTopColor: p.divider,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: MARK_GAP }}>
        <StatusMark mark={row.mark} p={p} />
        {clampTitles && row.title.length > 90 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "Collapse contract title" : "Expand contract title"}
            onPress={() => setExpanded((v) => !v)}
            style={({ pressed }) => ({ flex: 1, minWidth: 0, opacity: pressed ? 0.72 : 1 })}
          >
            <Text
              numberOfLines={canClamp ? 2 : undefined}
              style={{ ...p.ui, fontWeight: fontWeights.medium, color: p.ink }}
            >
              {row.title}
            </Text>
          </Pressable>
        ) : (
          <Text selectable style={{ ...p.ui, fontWeight: fontWeights.medium, color: p.ink, flex: 1, minWidth: 0 }}>
            {row.title}
          </Text>
        )}
      </View>

      <View
        style={{
          paddingLeft: ROW_CONTENT_INSET,
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 4.5,
          alignItems: "center",
        }}
      >
        {row.gates.map((gate, i) => (
          <GatePill key={`${gate.label}-${i}`} gate={gate} p={p} />
        ))}
        {row.needs.map((need) => (
          <NeedsPill key={need.id} need={need} p={p} />
        ))}
      </View>

      {hasFooter ? (
        <View
          style={{
            paddingLeft: ROW_CONTENT_INSET,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5, flex: 1, minWidth: 0 }}>
            {row.akumas.map((link, i) => {
              const faulted = link.life !== undefined && link.life !== "running";
              const color = !faulted ? p.subject : link.life === "hung" ? p.warning : p.vermilion;
              return (
                <View key={`${link.label}-${i}`} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  {i > 0 ? <MetaDot p={p} /> : null}
                  <Text
                    style={{
                      ...p.monoSmall,
                      fontWeight: faulted ? fontWeights.semibold : fontWeights.medium,
                      color,
                    }}
                  >
                    {faulted ? `${link.label} (${link.life})` : link.label}
                  </Text>
                </View>
              );
            })}
            {row.id ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1, minWidth: 0 }}>
                {row.akumas.length > 0 ? <MetaDot p={p} /> : null}
                <CopyableId value={row.id} label={compact ? shortOwnId(row.id) : undefined} p={p} />
              </View>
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

function AkumaRowView({
  row,
  p,
  ruled,
  compact,
  onOpenAgent,
}: {
  row: KanshiAkumaRowData;
  p: Palette;
  ruled: boolean;
  compact: boolean;
  onOpenAgent?: ((agentId: string) => void) | undefined;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const isRunning = row.life === "running";
  const headColor = isRunning ? p.ink : p.subject;
  const turn = row.facts[0]?.startsWith("turn/") ? row.facts[0] : undefined;
  const rightFacts = turn ? row.facts.slice(1) : row.facts;
  const rightTone = isRunning ? p.muted : row.life === "hung" ? p.warning : p.vermilion;
  const canOpenMirror = Boolean(row.mirrorAgentId && onOpenAgent);

  return (
    <View
      style={{
        paddingVertical: isRunning ? (compact ? 7 : 8.5) : (compact ? 5.5 : 6.5),
        gap: isRunning ? 5 : 3.5,
        borderTopWidth: ruled ? hairlineWidth : 0,
        borderTopColor: p.divider,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: MARK_GAP, flex: 1, minWidth: 0 }}>
          <StatusMark mark={row.mark} p={p} />
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flex: 1, minWidth: 0, flexWrap: "wrap" }}>
            <Text selectable style={{ ...p.ui, fontWeight: isRunning ? fontWeights.semibold : fontWeights.medium, color: headColor }}>
              {row.primary}
            </Text>
            {turn ? <Text style={{ ...p.monoSmall, color: p.faint }}>{turn}</Text> : null}
            {row.pendingCount > 0 ? (
              <View
                style={{
                  backgroundColor: withAlpha(p.warning, p.dark ? 0.16 : 0.12),
                  borderWidth: hairlineWidth,
                  borderColor: withAlpha(p.warning, p.dark ? 0.35 : 0.3),
                  borderRadius: 3.5,
                  paddingHorizontal: 5,
                  paddingVertical: 0.5,
                }}
              >
                <Text style={{ ...p.monoSmall, color: p.warning }}>{row.pendingCount} pending</Text>
              </View>
            ) : null}
            {row.watching ? (
              <View
                style={{
                  backgroundColor: withAlpha(p.success, p.dark ? 0.14 : 0.1),
                  borderWidth: hairlineWidth,
                  borderColor: withAlpha(p.success, p.dark ? 0.32 : 0.26),
                  borderRadius: 3.5,
                  paddingHorizontal: 5,
                  paddingVertical: 0.5,
                }}
              >
                <Text style={{ ...p.monoSmall, color: p.success }}>{row.watching}</Text>
              </View>
            ) : null}
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1, paddingTop: 2 }}>
          {rightFacts.length > 0 ? (
            <Text numberOfLines={1} style={{ ...p.monoSmall, color: rightTone, flexShrink: 1 }}>
              {rightFacts.join(" · ")}
            </Text>
          ) : null}
          {canOpenMirror && row.mirrorAgentId && onOpenAgent ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Open ${row.primary}`}
              hitSlop={hitSlop}
              onPress={() => onOpenAgent(row.mirrorAgentId!)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
                paddingHorizontal: 4,
                paddingVertical: 1,
                borderRadius: 3,
                borderWidth: hairlineWidth,
                borderColor: p.edge,
                opacity: pressed ? 0.55 : 1,
              })}
            >
              <Icon name="ArrowUpRight" size={10} color={p.muted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {row.awaitingApproval && row.awaitingApproval.length > 0 ? (
        <View
          style={{
            marginLeft: ROW_CONTENT_INSET,
            backgroundColor: withAlpha(p.warning, p.dark ? 0.08 : 0.06),
            borderLeftWidth: 2,
            borderLeftColor: p.warning,
            borderRadius: 4,
            paddingHorizontal: 8,
            paddingVertical: 5,
            gap: 2,
          }}
        >
          <Text style={{ ...p.monoSmall, fontWeight: fontWeights.semibold, color: p.warning }}>approval needed</Text>
          {row.awaitingApproval.map((line, i) => (
            <Text key={i} selectable numberOfLines={2} style={{ ...p.monoSmall, color: p.subject }}>
              {line}
            </Text>
          ))}
        </View>
      ) : row.preview ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={previewOpen ? "Collapse activity preview" : "Expand activity preview"}
          onPress={() => setPreviewOpen((v) => !v)}
          style={({ pressed }) => ({
            marginLeft: ROW_CONTENT_INSET,
            backgroundColor: p.subtleSurface,
            borderLeftWidth: 2,
            borderLeftColor: isRunning ? withAlpha(p.success, p.dark ? 0.5 : 0.42) : p.divider,
            borderRadius: 4,
            paddingHorizontal: 8,
            paddingVertical: 5,
            opacity: pressed ? 0.78 : 1,
          })}
        >
          <Text
            numberOfLines={previewOpen ? undefined : 2}
            style={{ ...(row.previewIsCommand ? p.monoSmall : p.uiSmall), color: p.subject }}
          >
            {row.preview}
          </Text>
        </Pressable>
      ) : null}

      {row.warnings.map((warning, i) => (
        <Text key={i} selectable style={{ ...p.monoSmall, color: p.vermilion, paddingLeft: ROW_CONTENT_INSET }}>
          ! {warning}
        </Text>
      ))}

      {(row.id && row.id !== row.primary) || row.otherAliases.length > 0 || row.contract || row.parent ? (
        <View
          style={{
            paddingLeft: ROW_CONTENT_INSET,
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 5,
          }}
        >
          {row.id && row.id !== row.primary ? <CopyableId value={row.id} p={p} /> : null}
          {row.otherAliases.map((extra, i) => (
            <View key={extra} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {(row.id && row.id !== row.primary) || i > 0 ? <MetaDot p={p} /> : null}
              <Text style={{ ...p.monoSmall, color: p.faint }}>{extra}</Text>
            </View>
          ))}
          {row.contract ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1, minWidth: 0 }}>
              {(row.id && row.id !== row.primary) || row.otherAliases.length > 0 ? <MetaDot p={p} /> : null}
              <CopyableId value={row.contract} label={compact ? shortRefId(row.contract) : undefined} p={p} />
            </View>
          ) : null}
          {row.parent ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {(row.id && row.id !== row.primary) || row.otherAliases.length > 0 || row.contract ? <MetaDot p={p} /> : null}
              <Text style={{ ...p.monoSmall, color: p.faint }}>by {row.parent}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function PriorityBadge({ priority, p }: { priority: number; p: Palette }) {
  const high = priority <= 1;
  const color = priority === 0 ? p.vermilion : priority === 1 ? p.warning : p.faint;
  return (
    <View
      style={{
        backgroundColor: high ? withAlpha(color, p.dark ? 0.16 : 0.11) : "transparent",
        borderWidth: hairlineWidth,
        borderColor: high ? withAlpha(color, p.dark ? 0.36 : 0.3) : p.edge,
        borderRadius: 3.5,
        paddingHorizontal: 4.5,
        paddingVertical: 0.5,
        marginTop: 1.5,
        flexShrink: 0,
      }}
    >
      <Text style={{ ...p.monoSmall, fontWeight: fontWeights.semibold, color }}>P{priority}</Text>
    </View>
  );
}

function DebtRowView({
  row,
  p,
  ruled,
  compact,
  clampTitles,
}: {
  row: KanshiDebtRowData;
  p: Palette;
  ruled: boolean;
  compact: boolean;
  clampTitles: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const canClamp = clampTitles && !expanded && row.title.length > 88;

  return (
    <View
      style={{
        paddingVertical: compact ? 5.5 : 7,
        gap: 3.5,
        borderTopWidth: ruled ? hairlineWidth : 0,
        borderTopColor: p.divider,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: MARK_GAP }}>
        <StatusMark mark={row.mark} p={p} />
        <PriorityBadge priority={row.priority} p={p} />
        {clampTitles && row.title.length > 88 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "Collapse debt title" : "Expand debt title"}
            onPress={() => setExpanded((v) => !v)}
            style={({ pressed }) => ({ flex: 1, minWidth: 0, opacity: pressed ? 0.72 : 1 })}
          >
            <Text numberOfLines={canClamp ? 2 : undefined} style={{ ...p.ui, color: p.ink }}>
              {row.title}
            </Text>
          </Pressable>
        ) : (
          <Text selectable style={{ ...p.ui, color: p.ink, flex: 1, minWidth: 0 }}>
            {row.title}
          </Text>
        )}
      </View>
      {row.id || row.disposition === "blocked" || row.contract ? (
        <View
          style={{
            paddingLeft: ROW_CONTENT_INSET,
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 5,
          }}
        >
          {row.id ? <CopyableId value={row.id} label={compact ? shortOwnId(row.id) : undefined} p={p} /> : null}
          {row.disposition === "blocked" ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {row.id ? <MetaDot p={p} /> : null}
              <Text style={{ ...p.monoSmall, color: p.warning }}>blocked</Text>
            </View>
          ) : null}
          {row.contract ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1, minWidth: 0 }}>
              {row.id || row.disposition === "blocked" ? <MetaDot p={p} /> : null}
              {row.contract.startsWith("kei/") ? (
                <CopyableId
                  value={row.contract}
                  label={compact ? shortRefId(row.contract) : undefined}
                  p={p}
                  tone="muted"
                />
              ) : (
                <Text style={{ ...p.monoSmall, color: p.muted }}>{row.contract}</Text>
              )}
            </View>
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

export type KanshiBoardFilter = "all" | "contracts" | "akumas" | "debts";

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
  const hasContracts =
    board.contracts.status === "unavailable" ||
    board.contracts.rows.length > 0 ||
    board.contracts.warnings.length > 0 ||
    board.contracts.skipped !== undefined;
  const hasAkumas =
    board.akumas.status === "unavailable" ||
    board.akumas.rows.length > 0 ||
    board.akumas.warnings.length > 0 ||
    board.akumas.skipped !== undefined;
  const hasDebts =
    board.debts.status === "unavailable" ||
    board.debts.rows.length > 0 ||
    board.debts.warnings.length > 0 ||
    board.debts.skipped !== undefined;

  const showContracts = hasContracts && (filter === "all" || filter === "contracts");
  const showAkumas = hasAkumas && (filter === "all" || filter === "akumas");
  const showDebts = hasDebts && (filter === "all" || filter === "debts");

  if (!showContracts && !showAkumas && !showDebts) {
    return (
      <View style={{ paddingVertical: 14, flexDirection: "row", alignItems: "center", gap: MARK_GAP }}>
        <StatusMark mark="○" p={p} />
        <Text style={{ ...p.monoSmall, color: p.faint }}>world empty</Text>
      </View>
    );
  }

  let firstSection = true;
  const takeFirst = () => {
    const current = firstSection;
    firstSection = false;
    return current;
  };

  const contractCount = [
    sectionCountLabel(board.contracts.rows.length, board.contracts.total || board.contracts.rows.length, false, board.contracts.skipped),
    board.contracts.dispatchPartial !== undefined ? "Dispatch partial" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  const runningAkumas = board.akumas.rows.filter((row) => row.life === "running");
  const otherAkumas = board.akumas.rows.filter((row) => row.life !== "running");
  const splitAkumaGroups = runningAkumas.length > 0 && otherAkumas.length > 0;

  const visibleDebts =
    filter === "all" && debtPreviewLimit !== undefined && board.debts.rows.length > debtPreviewLimit
      ? board.debts.rows.slice(0, debtPreviewLimit)
      : board.debts.rows;
  const hiddenDebtsPreview = board.debts.rows.length > visibleDebts.length;
  const totalDebts = board.debts.total ?? board.debts.rows.length;

  return (
    <View>
      {showContracts ? (
        <View>
          {filter === "all" ? (
            <SectionHeader
              label="CONTRACTS"
              countText={board.contracts.status === "unavailable" ? "unavailable" : contractCount || undefined}
              tone={board.contracts.status === "unavailable" ? "danger" : "normal"}
              p={p}
              first={takeFirst()}
            />
          ) : null}
          {board.contracts.diagnostic ? (
            <Text selectable style={{ ...p.monoSmall, color: p.vermilion, paddingVertical: 4 }}>
              ! {board.contracts.diagnostic}
            </Text>
          ) : null}
          {board.contracts.rows.map((row, index) => (
            <ContractRowView
              key={row.id || `c-${index}`}
              row={row}
              p={p}
              ruled={index > 0}
              compact={compact}
              clampTitles={clampTitles}
            />
          ))}
          {board.contracts.skipped !== undefined ? (
            <Text style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 4 }}>
              ! {board.contracts.skipped} journal{board.contracts.skipped === 1 ? "" : "s"} skipped
            </Text>
          ) : null}
          {board.contracts.warnings.map((w, i) => (
            <Text key={i} selectable style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 3 }}>
              ! {w}
            </Text>
          ))}
        </View>
      ) : null}

      {showAkumas ? (
        <View>
          {filter === "all" ? (
            <SectionHeader
              label="AKUMA"
              countText={
                board.akumas.status === "unavailable"
                  ? "unavailable"
                  : sectionCountLabel(board.akumas.rows.length, board.akumas.total, board.akumas.more, board.akumas.skipped)
              }
              tone={board.akumas.status === "unavailable" ? "danger" : "normal"}
              p={p}
              first={takeFirst()}
            />
          ) : null}
          {board.akumas.diagnostic ? (
            <Text selectable style={{ ...p.monoSmall, color: p.vermilion, paddingVertical: 4 }}>
              ! {board.akumas.diagnostic}
            </Text>
          ) : null}
          {splitAkumaGroups ? (
            <>
              {runningAkumas.map((row, index) => (
                <AkumaRowView
                  key={row.id || `ar-${index}`}
                  row={row}
                  p={p}
                  ruled={index > 0}
                  compact={compact}
                  onOpenAgent={onOpenAgent}
                />
              ))}
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 6, paddingBottom: 2 }}>
                <Text style={{ ...p.monoSmall, color: p.faint, letterSpacing: 0.4 }}>
                  attention · {otherAkumas.length}
                </Text>
                <View style={{ flex: 1, height: hairlineWidth, backgroundColor: p.divider }} />
              </View>
              {otherAkumas.map((row, index) => (
                <AkumaRowView
                  key={row.id || `ao-${index}`}
                  row={row}
                  p={p}
                  ruled={index > 0}
                  compact={compact}
                  onOpenAgent={onOpenAgent}
                />
              ))}
            </>
          ) : (
            board.akumas.rows.map((row, index) => (
              <AkumaRowView
                key={row.id || `a-${index}`}
                row={row}
                p={p}
                ruled={index > 0}
                compact={compact}
                onOpenAgent={onOpenAgent}
              />
            ))
          )}
          {board.akumas.skipped !== undefined ? (
            <Text style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 4 }}>
              ! {board.akumas.skipped} skipped
            </Text>
          ) : null}
          {board.akumas.warnings.map((w, i) => (
            <Text key={i} selectable style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 3 }}>
              ! {w}
            </Text>
          ))}
          {board.akumas.more ? (
            <Text style={{ ...p.monoSmall, color: p.faint, paddingTop: 4, paddingLeft: ROW_CONTENT_INSET }}>
              {moreFooter(board.akumas.rows.length, board.akumas.total)}
            </Text>
          ) : null}
        </View>
      ) : null}

      {showDebts ? (
        <View>
          {filter === "all" ? (
            <SectionHeader
              label="DEBTS"
              countText={
                board.debts.status === "unavailable"
                  ? "unavailable"
                  : sectionCountLabel(board.debts.rows.length, board.debts.total, board.debts.more, board.debts.skipped)
              }
              tone={board.debts.status === "unavailable" ? "danger" : "normal"}
              p={p}
              first={takeFirst()}
            />
          ) : null}
          {board.debts.diagnostic ? (
            <Text selectable style={{ ...p.monoSmall, color: p.vermilion, paddingVertical: 4 }}>
              ! {board.debts.diagnostic}
            </Text>
          ) : null}
          {visibleDebts.map((row, index) => (
            <DebtRowView
              key={row.id || `d-${index}`}
              row={row}
              p={p}
              ruled={index > 0}
              compact={compact}
              clampTitles={clampTitles}
            />
          ))}
          {board.debts.skipped !== undefined ? (
            <Text style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 4 }}>
              ! {board.debts.skipped} skipped
            </Text>
          ) : null}
          {board.debts.warnings.map((w, i) => (
            <Text key={i} selectable style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 3 }}>
              ! {w}
            </Text>
          ))}
          {hiddenDebtsPreview && onShowAllDebts ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`View all ${totalDebts} debts`}
              hitSlop={hitSlop}
              onPress={onShowAllDebts}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingTop: 6,
                paddingLeft: ROW_CONTENT_INSET,
                opacity: pressed ? 0.55 : 1,
              })}
            >
              <Text style={{ ...p.monoSmall, color: p.muted }}>
                View all {totalDebts} debts
              </Text>
              <Icon name="ChevronRight" size={11} color={p.faint} />
            </Pressable>
          ) : board.debts.more ? (
            <Text style={{ ...p.monoSmall, color: p.faint, paddingTop: 4, paddingLeft: ROW_CONTENT_INSET }}>
              {moreFooter(visibleDebts.length, board.debts.total)}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
