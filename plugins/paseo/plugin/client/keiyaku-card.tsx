import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { MarkdownBlock, type MarkdownTokens } from "@astrosheep/paseo-ui/markdown";
import { fontWeights, rowSpacing, typography, withAlpha, type Typography } from "@astrosheep/paseo-ui/theme";
import { CopyButton, DisclosureRow } from "@astrosheep/paseo-ui/primitives";
import type {
  KeiyakuBadge,
  KeiyakuRow,
  KeiyakuTone,
  KeiyakuToolCardData,
} from "../shared/timeline-tool.js";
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

function keiyakuMarkdownTokens(p: Palette): MarkdownTokens {
  return {
    text: p.ink,
    muted: p.muted,
    heading: p.ink,
    link: p.ink,
    code: p.ink,
    inlineCodeBg: p.subtleSurface,
    codeBg: p.insetBg,
    border: p.divider,
    quoteBorder: p.edge,
  };
}

function DrawerRow({
  row,
  p,
  mdTokens,
  type,
  compact,
  ruled,
}: {
  row: KeiyakuRow;
  p: Palette;
  mdTokens: MarkdownTokens;
  type: Typography;
  compact: boolean;
  ruled: boolean;
}) {
  const signal = toneColor(row.tone, p);
  const hasRichContent = Boolean(row.markdown || (row.activity && row.activity.length > 0));
  return (
    <View
      style={{
        gap: hasRichContent ? 5 : 1,
        paddingTop: ruled ? 7 : 1,
        paddingBottom: hasRichContent ? 3 : 2,
        borderTopWidth: ruled ? 0.5 : 0,
        borderTopColor: p.divider,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
        <Text style={{ ...p.monoSmall, color: signal, width: 10, textAlign: "center", marginTop: 1 }}>{glyphForTone(row.tone, row.state)}</Text>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
            <Text selectable style={{ ...p.mono, color: p.ink, flex: 1, minWidth: 0 }}>{row.label}</Text>
            {row.state ? <Text style={{ ...p.monoSmall, color: signal, flexShrink: 1 }}>{row.state}</Text> : null}
          </View>
          {row.detail ? <Text selectable style={{ ...p.monoSmall, color: p.faint }}>{row.detail}</Text> : null}
        </View>
      </View>
      {row.markdown ? (
        <View style={{ paddingLeft: 16 }}>
          <ScrollView style={{ maxHeight: compact ? 260 : 360 }} nestedScrollEnabled>
            <MarkdownBlock text={row.markdown} tokens={mdTokens} type={type} />
          </ScrollView>
        </View>
      ) : null}
      {row.activity && row.activity.length > 0 ? (
        <View style={{ paddingLeft: 16, gap: 3 }}>
          {row.activity.map((line, idx) => (
            <Text
              key={idx}
              selectable
              style={{ ...p.monoSmall, color: line.startsWith("!") ? p.vermilion : p.muted }}
            >
              {line}
            </Text>
          ))}
        </View>
      ) : null}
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
  const type = useMemo(() => typography(theme, layout.platform), [theme, layout.platform]);
  const mdTokens = useMemo(() => keiyakuMarkdownTokens(p), [p]);
  const badges = pickHeaderBadges(data, layout.compact);
  const hasBody = Boolean(data.body?.trim());
  const hasDrawerContent = Boolean(hasBody || data.prompt || data.summary || data.rows.length > 0 || data.error);
  const canExpand = Boolean(hasDrawerContent || data.subtitle || data.copyId);
  const useMarkdown =
    data.status === "completed" &&
    (data.bodyKind === "document" || data.bodyKind === "answer");
  const promptUsesMarkdown = data.verb !== "amend" && data.verb !== "debt.update";
  const isDispatch = data.verb === "tell" || data.verb === "spawn" || data.verb === "fork";
  const promptFirst = Boolean(data.prompt) && isDispatch;
  const bodyLines = data.body ? data.body.split(/\r?\n/u).filter((line) => line.trim().length > 0) : [];
  const compactReceiptFooter = data.bodyKind === "receipt" && !data.error && bodyLines.length > 0 && bodyLines.length <= 2;
  const bodyLabel =
    data.bodyKind === "document"
      ? "Document"
      : data.bodyKind === "answer"
        ? "Answer"
        : data.bodyKind === "output"
          ? "Output"
          : "Receipt";
  const otherBadges = data.badges.filter((b) => !badges.includes(b));
  const secondary = otherBadges.find((b) => b.tone === "success" || b.tone === "danger" || b.tone === "warning");
  const preview = [secondary?.label, data.error ?? data.summary ?? data.subtitle].filter(Boolean).join(" · ");
  const metaLabel = data.subtitle ?? (data.copyId !== data.target ? data.copyId : null);
  const canFloatCopyOnSection = !metaLabel && Boolean(data.copyId) && (Boolean(data.prompt) || (hasBody && !compactReceiptFooter));
  const showMetaHeader = Boolean(metaLabel || (data.copyId && !canFloatCopyOnSection));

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

  const copyOnPrompt = canFloatCopyOnSection && (promptFirst || !hasBody);
  const copyOnReceipt = canFloatCopyOnSection && !copyOnPrompt;

  const renderBodySection = (ruled: boolean) =>
    hasBody && data.body ? (
      compactReceiptFooter ? (
        <View style={ruled ? { paddingTop: 6, borderTopWidth: 0.5, borderTopColor: p.divider } : undefined}>
          <Text selectable style={{ ...p.monoSmall, color: p.faint }}>
            {data.body.trim()}
          </Text>
        </View>
      ) : (
        <View style={{ gap: 4, ...(ruled ? { paddingTop: 7, borderTopWidth: 0.5, borderTopColor: p.divider } : {}) }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ ...p.monoSmall, color: p.faint }}>{bodyLabel}</Text>
            {copyOnReceipt ? copyIdButton : null}
          </View>
          <ScrollView
            style={{ maxHeight: useMarkdown ? (layout.compact ? 320 : 420) : (layout.compact ? 240 : 320) }}
            nestedScrollEnabled
          >
            {useMarkdown ? (
              <MarkdownBlock text={data.body} tokens={mdTokens} type={type} />
            ) : (
              <Text selectable style={{ ...p.monoSmall, color: p.muted }}>{data.body}</Text>
            )}
          </ScrollView>
        </View>
      )
    ) : null;

  const renderPromptSection = (ruled: boolean) =>
    data.prompt ? (
      <View style={{ gap: 4, ...(ruled ? { paddingTop: 7, borderTopWidth: 0.5, borderTopColor: p.divider } : {}) }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ ...p.monoSmall, color: p.faint }}>{promptLabelForVerb(data.verb)}</Text>
          {copyOnPrompt ? copyIdButton : null}
        </View>
        <ScrollView style={{ maxHeight: layout.compact ? 260 : 340 }} nestedScrollEnabled>
          {promptUsesMarkdown ? (
            <MarkdownBlock text={data.prompt} tokens={mdTokens} type={type} />
          ) : (
            <Text selectable style={{ ...p.monoSmall, color: p.muted }}>{data.prompt}</Text>
          )}
        </ScrollView>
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
    <View style={{ marginBottom: rowSpacing.marginBottom }}>
      <DisclosureRow
        expanded={expanded}
        disabled={!canExpand}
        onToggle={() => setExpanded((v: boolean) => !v)}
        accessibilityLabel={`${expanded ? "Collapse" : "Expand"} keiyaku ${data.title}`}
        header={header}
      >
        <View
          style={{
            marginTop: 4,
            backgroundColor: p.drawerBg,
            borderColor: hasDanger(data) ? withAlpha(p.vermilion, p.dark ? 0.36 : 0.3) : p.edge,
            borderWidth: 0.5,
            borderRadius: 4,
            paddingHorizontal: layout.compact ? 10 : 12,
            paddingVertical: 8,
            gap: 8,
          }}
        >
          {showMetaHeader ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: metaLabel ? "space-between" : "flex-end",
                gap: 8,
                ...(hasDrawerContent ? { paddingBottom: 6, borderBottomWidth: 0.5, borderBottomColor: p.divider } : {}),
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
          {!hasBody && !data.prompt && data.rows.length === 0 && data.summary && data.summary !== data.error && data.summary !== metaLabel ? <Text selectable style={{ ...p.ui, color: p.ink }}>{data.summary}</Text> : null}
          {data.rows.length > 0 ? (
            <View style={{ gap: 4 }}>
              {data.rows.map((row, index) => (
                <DrawerRow
                  key={`${row.label}-${index}`}
                  row={row}
                  p={p}
                  mdTokens={mdTokens}
                  type={type}
                  compact={layout.compact}
                  ruled={index > 0}
                />
              ))}
            </View>
          ) : null}
          {promptFirst ? renderPromptSection(data.rows.length > 0) : renderBodySection(data.rows.length > 0)}
          {promptFirst ? renderBodySection(Boolean(data.prompt) || data.rows.length > 0) : renderPromptSection(hasBody || data.rows.length > 0)}
        </View>
      </DisclosureRow>
    </View>
  );
}
