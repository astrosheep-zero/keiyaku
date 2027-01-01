import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { DiffBlock, diffEdits, type DiffTokens } from "@astrosheep/paseo-ui/diff";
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
  bottomRule,
  buildPalette,
  flexText,
  rowChrome,
  SEAL_CHAR,
  SEAL_GAP,
  SealStamp,
  SUMMARY_INSET,
  toneColor,
  topRule,
  type Palette,
} from "./palette.js";

function glyphForTone(tone: KeiyakuTone | null, state?: string | null): string {
  if (state === "running") return "●";
  if (state === "stranded") return "!";
  if (tone === "success") return "✓";
  if (tone === "warning") return "⧗";
  if (tone === "danger") return "×";
  return tone === "accent" ? "▸" : "·";
}

const isLanded = (d: KeiyakuToolCardData) => d.badges.some((b) => b.label === "landed" || b.label === "accepted");
const hasDanger = (d: KeiyakuToolCardData) =>
  d.status === "failed" || d.badges.some((b) => b.tone === "danger") || d.rows.some((r) => r.tone === "danger");

function formatBadgeText(badge: KeiyakuBadge): string {
  return badge.tone === "accent" || badge.tone === "muted"
    ? badge.label
    : `${glyphForTone(badge.tone, badge.label)} ${badge.label}`;
}

function promptLabelForVerb(verb: string): string {
  if (verb === "bind") return "Terms";
  if (verb === "review") return "Review";
  if (verb === "amend" || verb === "abandon") return "Reason";
  if (verb === "report" || verb === "deliver") return "Note";
  return "Prompt";
}

function pickHeaderBadges(data: KeiyakuToolCardData, compact: boolean): KeiyakuBadge[] {
  const rank = (b: KeiyakuBadge) => (b.tone === "danger" ? 0 : b.tone === "warning" ? 1 : b.tone === "success" ? 2 : 3);
  return [...data.badges].sort((a, b) => rank(a) - rank(b)).slice(0, compact && data.target ? 1 : 2);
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

function keiyakuDiffTokens(p: Palette): DiffTokens {
  return {
    text: p.ink,
    muted: p.muted,
    add: p.success,
    remove: p.red,
    surface: p.insetBg,
    headerBg: p.subtleSurface,
    border: p.divider,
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
        ...topRule(p, ruled, 0.5),
      }}
    >
      <View style={rowChrome(6, "flex-start")}>
        <Text style={{ ...p.monoSmall, color: signal, width: 10, textAlign: "center", marginTop: 1 }}>{glyphForTone(row.tone, row.state)}</Text>
        <View style={{ ...flexText, gap: 1 }}>
          <View style={{ ...rowChrome(8, "baseline"), justifyContent: "space-between" }}>
            <Text selectable style={{ ...p.mono, color: p.ink, ...flexText }}>{row.label}</Text>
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
              style={{ ...p.monoSmall, color: p.muted }}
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
  const diffTokens = useMemo(() => keiyakuDiffTokens(p), [p]);
  const hasEdits = data.edits.length > 0;
  const diffSummary = useMemo(() => data.edits.length > 0 ? diffEdits(data.edits) : null, [data.edits]);
  const compact = layout.compact;
  const badges = pickHeaderBadges(data, compact);
  const danger = hasDanger(data);
  const landed = data.status === "completed" && isLanded(data);
  const warning = data.status === "running" || data.badges.some((b) => b.tone === "warning");
  const sealColor = danger ? p.red : warning ? p.warning : landed ? p.success : p.muted;
  const hasBody = Boolean(data.body?.trim());
  const hasDrawerContent = Boolean(hasBody || data.prompt || hasEdits || data.summary || data.rows.length > 0 || data.error);
  const canExpand = Boolean(hasDrawerContent || data.subtitle || data.copyId);
  const useMarkdown =
    data.status === "completed" &&
    (data.bodyKind === "document" || data.bodyKind === "answer");
  const isDispatch = data.verb === "tell" || data.verb === "spawn" || data.verb === "fork";
  const promptFirst = Boolean(data.prompt) && isDispatch;
  const bodyLines = data.body ? data.body.split(/\r?\n/u).filter((line) => line.trim().length > 0) : [];
  const compactReceiptFooter = data.bodyKind === "receipt" && !data.error && bodyLines.length > 0 && bodyLines.length <= 2;
  const bodyLabel = { document: "Document", answer: "Answer", output: "Output", receipt: "Receipt" }[data.bodyKind] ?? "Receipt";
  const otherBadges = data.badges.filter((b) => !badges.includes(b));
  const secondary = otherBadges.find((b) => b.tone === "success" || b.tone === "danger" || b.tone === "warning");
  const preview = [secondary?.label, data.error ?? data.summary ?? data.subtitle].filter(Boolean).join(" · ");
  const metaLabel = data.subtitle ?? (data.copyId !== data.target ? data.copyId : null);
  const canFloatCopyOnSection = !metaLabel && Boolean(data.copyId) && (hasEdits || Boolean(data.prompt) || (hasBody && !compactReceiptFooter));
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

  const bodySection = hasBody && data.body ? {
    label: bodyLabel, value: data.body, markdown: useMarkdown,
    height: useMarkdown ? (compact ? 320 : 420) : (compact ? 240 : 320),
    copy: canFloatCopyOnSection && !hasEdits && !promptFirst, footer: compactReceiptFooter,
  } : null;
  const promptSection = data.prompt ? {
    label: promptLabelForVerb(data.verb), value: data.prompt, markdown: true,
    height: compact ? 260 : 340, copy: canFloatCopyOnSection && !hasEdits && (promptFirst || !hasBody), footer: false,
  } : null;
  const reasonAboveEdits = data.verb === "amend" && hasEdits ? promptSection : null;
  const sections = (promptFirst ? [promptSection, bodySection] : [bodySection, reasonAboveEdits ? null : promptSection]).filter((section) => section !== null);
  const renderSection = (section: typeof sections[number], i: number) => {
    const { label, value, markdown, height, copy, footer } = section;
    const ruled = i > 0 || (hasEdits && section !== reasonAboveEdits) || data.rows.length > 0;
    const rule = ruled ? { ...topRule(p, true, 0.5), paddingTop: footer ? 6 : 7 } : undefined;
    if (footer) return (
      <View key={label} style={rule}>
        <Text selectable style={{ ...p.monoSmall, color: p.faint }}>{value.trim()}</Text>
      </View>
    );
    return (
      <View key={label} style={{ gap: 4, ...rule }}>
        <View style={{ ...rowChrome(8), justifyContent: "space-between" }}>
          <Text style={{ ...p.monoSmall, color: p.faint }}>{label}</Text>
          {copy ? copyIdButton : null}
        </View>
        <ScrollView style={{ maxHeight: height }} nestedScrollEnabled>
          {markdown ? <MarkdownBlock text={value} tokens={mdTokens} type={type} />
            : <Text selectable style={{ ...p.monoSmall, color: p.muted }}>{value}</Text>}
        </ScrollView>
      </View>
    );
  };

  const header = (
    <View style={{ gap: 1.5, paddingVertical: compact ? 1.5 : 1 }}>
      <View style={rowChrome(SEAL_GAP)}>
        <SealStamp char={SEAL_CHAR[data.archetype]} color={sealColor} filled={landed} p={p} />
        <View style={{ ...rowChrome(6, "baseline"), ...flexText }}>
          <Text style={{ ...p.mono, color: p.muted, flexShrink: 0 }} numberOfLines={1}>{data.title}</Text>
          {data.target ? (
            <Text style={{ ...p.ui, color: expanded ? p.ink : p.sub, fontWeight: expanded ? fontWeights.medium : fontWeights.regular, flex: 1, minWidth: 0 }} numberOfLines={1}>
              {data.target}
            </Text>
          ) : null}
        </View>
        {diffSummary && (diffSummary.added > 0 || diffSummary.removed > 0) ? (
          <Text style={p.monoSmall}>
            <Text style={{ color: p.success }}>{`+${diffSummary.added}`}</Text>{" "}
            <Text style={{ color: p.red }}>{`-${diffSummary.removed}`}</Text>
          </Text>
        ) : null}
        {badges.length > 0 ? (
          <Text numberOfLines={1} style={{ ...p.monoSmall, flexShrink: data.target ? 1 : 0, ...(data.target ? { maxWidth: compact ? "42%" : "38%" } : {}) }}>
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
        <Text style={{ ...p.uiSmall, color: data.error ? p.red : p.muted, paddingLeft: SUMMARY_INSET }} numberOfLines={2}>{preview}</Text>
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
            borderColor: danger ? withAlpha(p.red, p.dark ? 0.36 : 0.3) : p.edge,
            borderWidth: 0.5,
            borderRadius: 4,
            paddingHorizontal: compact ? 10 : 12,
            paddingVertical: 8,
            gap: 8,
          }}
        >
          {showMetaHeader ? (
            <View style={{ ...rowChrome(8), justifyContent: metaLabel ? "space-between" : "flex-end",
              ...(hasDrawerContent ? { ...bottomRule(p, 0.5), paddingBottom: 6 } : {}) }}>
              {metaLabel ? <Text selectable style={{ ...p.monoSmall, color: p.faint, ...flexText }}>{metaLabel}</Text> : null}
              {copyIdButton}
            </View>
          ) : null}
          {otherBadges.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {otherBadges.map((b, i) => <Text key={i} style={{ ...p.monoSmall, color: toneColor(b.tone, p) }}>{formatBadgeText(b)}</Text>)}
            </View>
          ) : null}
          {data.error && !data.body?.includes(data.error) ? <Text selectable style={{ ...p.uiSmall, color: p.red }}>{data.error}</Text> : null}
          {!hasBody && !hasEdits && !data.prompt && data.rows.length === 0 && data.summary && data.summary !== data.error && data.summary !== metaLabel ? <Text selectable style={{ ...p.ui, color: p.ink }}>{data.summary}</Text> : null}
          {data.rows.length > 0 ? (
            <View style={{ gap: 4 }}>
              {data.rows.map((row, index) => (
                <DrawerRow
                  key={`${row.label}-${index}`}
                  row={row}
                  p={p}
                  mdTokens={mdTokens}
                  type={type}
                  compact={compact}
                  ruled={index > 0}
                />
              ))}
            </View>
          ) : null}
          {reasonAboveEdits ? renderSection(reasonAboveEdits, 0) : null}
          {hasEdits ? (
            <View style={{ gap: 4, ...(reasonAboveEdits || data.rows.length > 0 ? { ...topRule(p, true, 0.5), paddingTop: 7 } : {}) }}>
              <View style={{ ...rowChrome(8), justifyContent: "space-between" }}>
                <Text style={{ ...p.monoSmall, color: p.faint }}>Edits</Text>
                {canFloatCopyOnSection ? copyIdButton : null}
              </View>
              <ScrollView style={{ maxHeight: compact ? 260 : 340 }} nestedScrollEnabled>
                <DiffBlock edits={data.edits} tokens={diffTokens} type={type} maxLines={120} />
              </ScrollView>
            </View>
          ) : null}
          {sections.map(renderSection)}
        </View>
      </DisclosureRow>
    </View>
  );
}
