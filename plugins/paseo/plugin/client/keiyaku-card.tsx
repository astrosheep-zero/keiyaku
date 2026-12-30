import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { fontWeights, withAlpha } from "@astrosheep/paseo-ui/theme";
import { CopyButton, DisclosureRow, InsetScrollBox } from "@astrosheep/paseo-ui/primitives";
import type {
  KeiyakuBadge,
  KeiyakuRow,
  KeiyakuTone,
  KeiyakuToolCardData,
} from "../shared/timeline-tool.js";
import { KanshiBoardView, parseKanshiBoardText } from "./kanshi-board.js";
import {
  buildPalette,
  SEAL_CHAR,
  SEAL_GAP,
  SealStamp,
  SUMMARY_INSET,
  toneColor,
  type Palette,
} from "./palette.js";

function glyphForTone(tone: KeiyakuTone | null, state?: string | null): string {
  if (state && /\brunning\b/iu.test(state)) return "●";
  if (state && /\bstranded\b/iu.test(state)) return "!";
  if (tone === "success") return "✓";
  if (tone === "warning") return "⧗";
  if (tone === "danger") return "×";
  return tone === "accent" ? "▸" : "·";
}

const isLanded = (d: KeiyakuToolCardData) => d.badges.some((b) => b.label === "landed" || b.label === "accepted");
const hasDanger = (d: KeiyakuToolCardData) =>
  d.status === "failed" || d.badges.some((b) => b.tone === "danger") || d.rows.some((r) => r.tone === "danger");

function formatBadgeText(badge: KeiyakuBadge): string {
  const lower = badge.label.toLowerCase();
  if (lower === "running") return "● running";
  if (["landed", "satisfied", "passed", "told", "spawned", "forked"].includes(lower)) return `✓ ${badge.label}`;
  if (lower === "not placed" || lower === "stale" || lower === "canceled") return `⧗ ${badge.label}`;
  if (["unsatisfied", "failed", "usage", "refused"].includes(lower)) return `× ${badge.label}`;
  return badge.label;
}

function isTrivialDispatchAck(data: KeiyakuToolCardData): boolean {
  if (data.status !== "completed" || data.error || !data.prompt || !data.body) return false;
  if (data.verb !== "tell" && data.verb !== "spawn" && data.verb !== "fork") return false;
  const lines = data.body
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0 || lines.length > 2) return false;
  if (!/^(?:✓\s+(?:told|spawned|forked)\b|▸\s+\S+\s+(?:told|spawned|forked)\b)/u.test(lines[0]!)) return false;
  return lines.length === 1 || /^input\s+[0-9a-f-]{8,}$/iu.test(lines[1]!);
}

function promptLabelForVerb(verb: string): string {
  if (verb === "bind") return "Terms";
  if (verb === "amend" || verb === "debt.update") return "Edits";
  if (verb === "review") return "Review";
  if (verb === "arc") return "Chapter";
  if (verb === "report" || verb === "deliver" || verb === "abandon") return "Note";
  return "Prompt";
}

function pickHeaderBadges(data: KeiyakuToolCardData, compact: boolean): KeiyakuBadge[] {
  const rank = (b: KeiyakuBadge) => (b.tone === "danger" ? 0 : b.tone === "warning" ? 1 : b.tone === "success" ? 2 : 3);
  return [...data.badges].sort((a, b) => rank(a) - rank(b)).slice(0, compact && data.target ? 1 : 2);
}

function HankoSeal({ data, p }: { data: KeiyakuToolCardData; p: Palette }) {
  const landed = data.status === "completed" && isLanded(data);
  const danger = hasDanger(data);
  const running = data.status === "running";
  const warning = data.badges.some((b) => b.tone === "warning");
  const color = danger ? p.vermilion : warning || running ? p.warning : landed ? p.success : p.muted;
  return <SealStamp char={SEAL_CHAR[data.archetype]} color={color} filled={landed} p={p} />;
}

function DrawerRow({ row, p, ruled }: { row: KeiyakuRow; p: Palette; ruled: boolean }) {
  const signal = toneColor(row.tone, p);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingVertical: 3.5, borderTopWidth: ruled ? 0.5 : 0, borderTopColor: p.divider }}>
      <Text style={{ ...p.monoSmall, color: signal, width: 10, textAlign: "center", marginTop: 1 }}>{glyphForTone(row.tone, row.state)}</Text>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
          <Text selectable style={{ ...p.mono, color: p.ink, flex: 1, minWidth: 0 }}>{row.label}</Text>
          {row.state ? <Text style={{ ...p.monoSmall, color: signal, flexShrink: 1 }}>{row.state}</Text> : null}
        </View>
        {row.detail ? <Text selectable style={{ ...p.uiSmall, color: p.muted }}>{row.detail}</Text> : null}
      </View>
    </View>
  );
}

export function KeiyakuToolCard({
  item,
  theme,
  layout,
  defaultExpanded = false,
}: PluginTimelineItemProps<KeiyakuToolCardData> & { defaultExpanded?: boolean }) {
  const data = item.data;
  const [expanded, setExpanded] = useState(defaultExpanded);

  const p = useMemo(() => buildPalette(theme, layout.platform), [theme, layout.platform]);
  const badges = pickHeaderBadges(data, layout.compact);
  const rawHasBody = Boolean(data.body?.trim());
  const showBody = rawHasBody && !isTrivialDispatchAck(data);
  const hasDrawerContent = Boolean(showBody || data.prompt || data.summary || data.rows.length > 0 || data.error);
  const canExpand = Boolean(hasDrawerContent || data.subtitle || data.copyId);
  const useMarkdown = data.verb === "show" && data.status === "completed";
  const promptUsesMarkdown = data.verb !== "amend" && data.verb !== "debt.update";
  const promptFirst = Boolean(data.prompt) && (data.verb === "tell" || data.verb === "spawn" || data.verb === "fork");
  const otherBadges = data.badges.filter((b) => !badges.includes(b));
  const secondary = otherBadges.find((b) => b.tone === "success" || b.tone === "danger" || b.tone === "warning");
  const preview = [secondary?.label, data.error ?? data.summary ?? data.subtitle].filter(Boolean).join(" · ");
  const metaLabel = data.subtitle ?? (data.copyId !== data.target ? data.copyId : null);
  const canFloatCopyOnSection = !metaLabel && Boolean(data.copyId) && (Boolean(data.prompt) || (showBody && data.verb !== "kanshi"));
  const showMetaHeader = Boolean(metaLabel || (data.copyId && !canFloatCopyOnSection));

  const parsedKanshi = useMemo(
    () => (data.verb === "kanshi" && data.body ? parseKanshiBoardText(data.body) : null),
    [data.verb, data.body],
  );

  const copyIdButton = data.copyId ? (
    <CopyButton
      value={data.copyId}
      label="copy id"
      copiedLabel="copied"
      color={p.muted}
      copiedColor={p.success}
      textStyle={p.monoSmall}
      iconSize={11}
    />
  ) : null;

  const copyOnPrompt = canFloatCopyOnSection && (promptFirst || !showBody || data.verb === "kanshi");
  const copyOnReceipt = canFloatCopyOnSection && !copyOnPrompt;

  const bodySection =
    showBody && data.body ? (
      <View style={{ gap: 4 }}>
        {data.verb !== "kanshi" ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ ...p.monoSmall, color: p.faint }}>Receipt</Text>
            {copyOnReceipt ? copyIdButton : null}
          </View>
        ) : null}
        <InsetScrollBox
          maxHeight={data.verb === "kanshi" ? (layout.compact ? 360 : 500) : (layout.compact ? 200 : 280)}
          backgroundColor={data.verb === "kanshi" ? p.surface0 : p.insetBg}
          borderColor={p.divider}
          borderRadius={data.verb === "kanshi" ? 4 : 2}
          paddingHorizontal={data.verb === "kanshi" ? 12 : 8}
          paddingVertical={data.verb === "kanshi" ? 10 : 6}
          horizontal={!useMarkdown && data.verb !== "kanshi"}
        >
          {useMarkdown ? (
            <Markdown>{data.body}</Markdown>
          ) : parsedKanshi ? (
            <KanshiBoardView board={parsedKanshi} p={p} compact={layout.compact} clampTitles={layout.compact} />
          ) : (
            <Text selectable style={{ ...p.monoSmall, color: p.muted }}>{data.body}</Text>
          )}
        </InsetScrollBox>
      </View>
    ) : null;

  const promptSection = data.prompt ? (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ ...p.monoSmall, color: p.faint }}>{promptLabelForVerb(data.verb)}</Text>
        {copyOnPrompt ? copyIdButton : null}
      </View>
      <InsetScrollBox
        maxHeight={layout.compact ? 260 : 340}
        backgroundColor={promptUsesMarkdown ? p.surface0 : p.insetBg}
        borderColor={p.divider}
        borderRadius={3}
        paddingHorizontal={promptUsesMarkdown ? 10 : 8}
        paddingVertical={promptUsesMarkdown ? 8 : 6}
      >
        {promptUsesMarkdown ? (
          <Markdown>{data.prompt}</Markdown>
        ) : (
          <Text selectable style={{ ...p.monoSmall, color: p.muted }}>{data.prompt}</Text>
        )}
      </InsetScrollBox>
    </View>
  ) : null;

  const header = (
    <View style={{ gap: 1.5, paddingVertical: layout.compact ? 1.5 : 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SEAL_GAP }}>
        <HankoSeal data={data} p={p} />
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flex: 1, minWidth: 0 }}>
          <Text style={{ ...p.mono, color: p.muted, flexShrink: 0 }} numberOfLines={1}>{data.title}</Text>
          {data.target ? (
            <Text style={{ ...p.ui, color: expanded ? p.ink : p.subject, fontWeight: expanded ? fontWeights.medium : fontWeights.regular, flex: 1, minWidth: 0 }} numberOfLines={1}>
              {data.target}
            </Text>
          ) : null}
        </View>
        {badges.length > 0 ? (
          <Text numberOfLines={1} style={{ ...p.monoSmall, flexShrink: data.target ? 1 : 0, ...(data.target ? { maxWidth: layout.compact ? "42%" : "38%" } : {}) }}>
            {badges.map((b, i) => (
              <Text key={`${b.label}-${i}`} style={{ color: toneColor(b.tone, p) }}>
                {i > 0 ? <Text style={{ color: p.faint }}> · </Text> : null}
                {formatBadgeText(b)}
              </Text>
            ))}
          </Text>
        ) : null}
        {canExpand ? <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={11} color={p.faint} /> : null}
      </View>
      {!expanded && preview ? (
        <Text style={{ ...p.uiSmall, color: data.error ? p.vermilion : p.muted, paddingLeft: SUMMARY_INSET }} numberOfLines={2}>{preview}</Text>
      ) : null}
    </View>
  );

  return (
    <DisclosureRow
      expanded={expanded}
      disabled={!canExpand}
      onToggle={() => setExpanded((v: boolean) => !v)}
      accessibilityLabel={`${expanded ? "Collapse" : "Expand"} keiyaku ${data.title}`}
      header={header}
    >
      <View
        style={{
          marginTop: 3,
          backgroundColor: p.drawerBg,
          borderColor: hasDanger(data) ? withAlpha(p.vermilion, p.dark ? 0.36 : 0.3) : p.edge,
          borderWidth: 0.5,
          borderRadius: 4,
          paddingHorizontal: layout.compact ? 9 : 10,
          paddingVertical: 7,
          gap: 6,
        }}
      >
        {showMetaHeader ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: metaLabel ? "space-between" : "flex-end",
              gap: 8,
              ...(hasDrawerContent ? { paddingBottom: 5, borderBottomWidth: 0.5, borderBottomColor: p.divider } : {}),
            }}
          >
            {metaLabel ? <Text selectable style={{ ...p.monoSmall, color: p.faint, flex: 1, minWidth: 0 }}>{metaLabel}</Text> : null}
            {copyIdButton}
          </View>
        ) : null}
        {otherBadges.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {otherBadges.map((b, i) => <Text key={i} style={{ ...p.monoSmall, color: toneColor(b.tone, p) }}>{formatBadgeText(b)}</Text>)}
          </View>
        ) : null}
        {data.error && !data.body?.includes(data.error) ? <Text selectable style={{ ...p.uiSmall, color: p.vermilion }}>{data.error}</Text> : null}
        {!showBody && !data.prompt && data.summary && data.summary !== data.error && data.summary !== metaLabel ? <Text selectable style={{ ...p.ui, color: p.ink }}>{data.summary}</Text> : null}
        {data.rows.length > 0 ? (
          <View>
            {data.rows.map((row, index) => <DrawerRow key={`${row.label}-${index}`} row={row} p={p} ruled={index > 0} />)}
          </View>
        ) : null}
        {promptFirst ? promptSection : bodySection}
        {promptFirst ? bodySection : promptSection}
      </View>
    </DisclosureRow>
  );
}
