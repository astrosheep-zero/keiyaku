import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import {
  fontWeights,
  isDarkTheme,
  typography,
  withAlpha,
  type PluginPlatform,
  type TypographyStyle,
} from "@astrosheep/paseo-ui/theme";
import { CopyButton, DisclosureRow, InsetScrollBox } from "@astrosheep/paseo-ui/primitives";
import type {
  KeiyakuArchetype,
  KeiyakuBadge,
  KeiyakuRow,
  KeiyakuTone,
  KeiyakuToolCardData,
} from "../shared/timeline-tool.js";

type Theme = PluginTimelineItemProps<KeiyakuToolCardData>["theme"];

const SEAL_CHAR: Record<KeiyakuArchetype, string> = { gate: "契", dispatch: "悪", observe: "監", debt: "債" };
const SEAL_SIZE = 16;
const SEAL_GAP = 7;
const COLLAPSED_ERROR_INSET = SEAL_SIZE + SEAL_GAP;
const SEAL_FONT_WEB = '"Hiragino Mincho ProN", "Songti SC", "Yu Mincho", "PingFang SC", serif';

interface Palette {
  dark: boolean;
  drawerBg: string;
  insetBg: string;
  edge: string;
  sealEdge: string;
  divider: string;
  ink: string;
  subject: string;
  muted: string;
  faint: string;
  vermilion: string;
  success: string;
  warning: string;
  ui: TypographyStyle;
  uiSmall: TypographyStyle;
  mono: TypographyStyle;
  monoSmall: TypographyStyle;
  sealFont: string | undefined;
}

function buildPalette(theme: Theme, platform: PluginPlatform): Palette {
  const c = theme.colors;
  const dark = isDarkTheme(theme);
  const t = typography(theme, platform);
  const ink = c.foreground ?? (dark ? "#e5e3dd" : "#1f1c19");
  const muted = c.foregroundMuted ?? (dark ? "#88847c" : "#706b62");
  return {
    dark,
    drawerBg: c.surface1 ?? (dark ? "#1c1c1b" : "#faf9f6"),
    insetBg: c.surface2 ?? (dark ? "#151514" : "#f3f1ec"),
    edge: c.border ?? (dark ? "rgba(255,252,245,0.1)" : "rgba(28,25,23,0.11)"),
    sealEdge: dark ? "rgba(255,252,245,0.2)" : "rgba(28,25,23,0.22)",
    divider: dark ? "rgba(255,252,245,0.08)" : "rgba(28,25,23,0.08)",
    ink,
    subject: withAlpha(ink, 0.82),
    muted,
    faint: withAlpha(muted, dark ? 0.68 : 0.72),
    vermilion: dark ? "#d96b5b" : "#b53c2b",
    success: c.statusSuccess ?? (dark ? "#6eab7d" : "#3d6e49"),
    warning: c.statusWarning ?? (dark ? "#bd9462" : "#80603a"),
    ui: t.base,
    uiSmall: t.sm,
    mono: t.mono,
    monoSmall: t.monoSm,
    sealFont: platform === "web" ? SEAL_FONT_WEB : undefined,
  };
}

function toneColor(tone: KeiyakuTone | null, p: Palette): string {
  if (tone === "success") return p.success;
  if (tone === "warning") return p.warning;
  if (tone === "danger") return p.vermilion;
  return tone === "accent" ? p.muted : p.faint;
}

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
  if (lower === "landed" || lower === "satisfied" || lower === "passed") return `✓ ${badge.label}`;
  if (lower === "not placed" || lower === "stale" || lower === "canceled") return `⧗ ${badge.label}`;
  if (["unsatisfied", "failed", "usage", "refused"].includes(lower)) return `× ${badge.label}`;
  return badge.label;
}

function pickHeaderBadges(data: KeiyakuToolCardData, compact: boolean): KeiyakuBadge[] {
  if (data.status === "completed" && isLanded(data)) {
    const landed = data.badges.find((b) => b.label === "landed" || b.label === "accepted");
    return landed ? [landed] : data.badges.slice(0, 1);
  }
  const limit = compact && Boolean(data.target) ? 1 : 2;
  if (data.verb === "status") {
    const phase = data.badges.find((b) => !b.label.includes(":"));
    const alert = data.badges.find((b) => b.label.includes(":") && (b.tone === "danger" || b.tone === "warning"));
    return (alert && limit === 1 ? [alert] : [phase, alert]).filter((b): b is KeiyakuBadge => Boolean(b));
  }
  return data.badges.slice(0, limit);
}

function HankoSeal({ data, p }: { data: KeiyakuToolCardData; p: Palette }) {
  const landed = data.status === "completed" && isLanded(data);
  const danger = hasDanger(data);
  const running = data.status === "running";
  const color = landed || danger ? p.vermilion : running ? p.warning : p.muted;
  return (
    <View
      style={{
        width: SEAL_SIZE,
        height: SEAL_SIZE,
        borderRadius: 2,
        borderWidth: 0.75,
        borderColor: landed || danger ? withAlpha(p.vermilion, p.dark ? 0.6 : 0.54) : running ? withAlpha(p.warning, 0.52) : p.sealEdge,
        backgroundColor: landed ? withAlpha(p.vermilion, p.dark ? 0.18 : 0.11) : "transparent",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text style={{ fontFamily: p.sealFont, fontSize: 10, lineHeight: 12, fontWeight: landed ? fontWeights.semibold : fontWeights.medium, color }}>
        {SEAL_CHAR[data.archetype]}
      </Text>
    </View>
  );
}

function DrawerRow({ row, p, ruled }: { row: KeiyakuRow; p: Palette; ruled: boolean }) {
  const signal = toneColor(row.tone, p);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingVertical: 3.5, borderTopWidth: ruled ? 0.5 : 0, borderTopColor: p.divider }}>
      <Text style={{ ...p.monoSmall, color: signal, width: 10, textAlign: "center", marginTop: 1 }}>{glyphForTone(row.tone, row.state)}</Text>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
          <Text selectable style={{ ...p.mono, color: p.ink, flex: 1, minWidth: 0 }}>{row.label}</Text>
          {row.state ? <Text style={{ ...p.monoSmall, color: signal, flexShrink: 0 }}>{row.state}</Text> : null}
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
  const hasBody = Boolean(data.body && data.body.trim().length > 0 && data.body.trim() !== data.summary?.trim());
  const hasDrawerContent = Boolean(hasBody || data.prompt || data.summary || data.rows.length > 0 || data.error);
  const canExpand = Boolean(hasDrawerContent || data.subtitle || data.copyId);
  const useMarkdown = Boolean(data.body && ["show", "arc", "report", "bind"].includes(data.verb));
  const metaLabel =
    data.subtitle ??
    (data.copyId && data.copyId !== data.target ? data.copyId : null) ??
    (!hasDrawerContent && data.badges.length > 0 ? data.badges.map((b) => b.label).join(" · ") : null);
  const inlineCopy = Boolean(!metaLabel && data.copyId && !hasBody && !data.prompt && !data.summary && !data.error && data.rows.length > 0);
  const showMetaHeader = Boolean(metaLabel || (data.copyId && !inlineCopy));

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
      {!expanded && data.error ? (
        <Text style={{ ...p.uiSmall, color: p.vermilion, paddingLeft: COLLAPSED_ERROR_INSET }} numberOfLines={1}>{data.error}</Text>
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
            {metaLabel ? <Text selectable style={{ ...p.monoSmall, color: p.faint, flex: 1, minWidth: 0 }} numberOfLines={1}>{metaLabel}</Text> : null}
            {data.copyId ? (
              <CopyButton
                value={data.copyId}
                label="copy id"
                copiedLabel="copied"
                color={p.muted}
                copiedColor={p.success}
                textStyle={p.monoSmall}
                iconSize={11}
              />
            ) : null}
          </View>
        ) : null}
        {data.error ? <Text selectable style={{ ...p.uiSmall, color: p.vermilion }}>{data.error}</Text> : null}
        {data.summary && data.summary !== data.error ? <Text selectable style={{ ...p.ui, color: p.ink }}>{data.summary}</Text> : null}
        {data.prompt ? (
          <View style={{ borderLeftWidth: 1, borderLeftColor: withAlpha(p.vermilion, p.dark ? 0.42 : 0.34), paddingLeft: 8 }}>
            <Text selectable style={{ ...p.uiSmall, color: p.muted }}>{data.prompt}</Text>
          </View>
        ) : null}
        {data.rows.length > 0 ? (
          <View>
            {data.rows.map((row, index) => <DrawerRow key={`${row.label}-${index}`} row={row} p={p} ruled={index > 0} />)}
            {inlineCopy && data.copyId ? (
              <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingTop: 2 }}>
                <CopyButton
                  value={data.copyId}
                  label="copy id"
                  copiedLabel="copied"
                  color={p.muted}
                  copiedColor={p.success}
                  textStyle={p.monoSmall}
                  iconSize={11}
                />
              </View>
            ) : null}
          </View>
        ) : null}
        {hasBody && data.body ? (
          <InsetScrollBox
            maxHeight={layout.compact ? 200 : 280}
            backgroundColor={p.insetBg}
            borderColor={p.divider}
            borderRadius={2}
            paddingHorizontal={8}
            paddingVertical={6}
            horizontal={!useMarkdown}
          >
            {useMarkdown ? <Markdown>{data.body}</Markdown> : <Text selectable style={{ ...p.monoSmall, color: p.muted }}>{data.body}</Text>}
          </InsetScrollBox>
        ) : null}
      </View>
    </DisclosureRow>
  );
}
