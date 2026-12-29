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
const SUMMARY_INSET = SEAL_SIZE + SEAL_GAP;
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
  const rank = (b: KeiyakuBadge) => b.tone === "danger" ? 0 : b.tone === "warning" ? 1 : b.tone === "success" ? 2 : 3;
  return [...data.badges].sort((a, b) => rank(a) - rank(b)).slice(0, compact && data.target ? 1 : 2);
}

function HankoSeal({ data, p }: { data: KeiyakuToolCardData; p: Palette }) {
  const landed = data.status === "completed" && isLanded(data);
  const danger = hasDanger(data);
  const running = data.status === "running";
  const warning = data.badges.some(b => b.tone === "warning");
  const color = danger ? p.vermilion : warning || running ? p.warning : landed ? p.success : p.muted;
  return (
    <View
      style={{
        width: SEAL_SIZE,
        height: SEAL_SIZE,
        borderRadius: 2,
        borderWidth: 0.75,
        borderColor: landed || danger || warning || running ? withAlpha(color, p.dark ? 0.6 : 0.54) : p.sealEdge,
        backgroundColor: landed ? withAlpha(color, p.dark ? 0.18 : 0.11) : "transparent",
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
          {row.state ? <Text style={{ ...p.monoSmall, color: signal, flexShrink: 1 }}>{row.state}</Text> : null}
        </View>
        {row.detail ? <Text selectable style={{ ...p.uiSmall, color: p.muted }}>{row.detail}</Text> : null}
      </View>
    </View>
  );
}

function boardMarkColor(mark: string, p: Palette): string {
  if (mark === "●" || mark === "✓") return p.success;
  if (mark === "⧗" || mark === "‖" || mark === "?") return p.warning;
  if (mark === "✗" || mark === "!") return p.vermilion;
  return p.faint;
}

function checklistItemColor(item: string, p: Palette): string {
  if (item.startsWith("[x] ")) return p.success;
  if (item.startsWith("[!] ")) return p.vermilion;
  if (item.startsWith("[~] ") || item.startsWith("[?] ")) return p.warning;
  return p.muted;
}

function KanshiBoardBody({ text, p }: { text: string; p: Palette }) {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  return (
    <View style={{ gap: 1 }}>
      {lines.map((line, index) => {
        if (line.trim() === "") return <View key={index} style={{ height: 8 }} />;
        const section = /^(CONTRACTS|AKUMA|DEBTS)(.*)$/u.exec(line);
        if (section) {
          const tail = section[2]!;
          const unavailable = tail.includes("// unavailable");
          const absent = tail.includes("// absent");
          return (
            <Text key={index} selectable style={{ ...p.monoSmall, fontWeight: fontWeights.semibold, color: unavailable ? p.vermilion : absent ? p.faint : p.ink }}>
              {section[1]}
              {tail ? <Text style={{ fontWeight: fontWeights.regular, color: unavailable ? p.vermilion : p.muted }}>{tail}</Text> : null}
            </Text>
          );
        }
        if (/^…(?: \d+ more)?$/u.test(line) || line === "○ world empty") {
          return <Text key={index} selectable style={{ ...p.monoSmall, color: p.faint, paddingTop: 2 }}>{line}</Text>;
        }
        const row = /^ {2}([●○⧗‖✗×✓!?]) {2}(.*)$/u.exec(line) ?? /^([●○⧗‖✗×✓?]) (.*)$/u.exec(line);
        if (row) {
          const mark = row[1]!;
          const afterHeader = index > 0 && /^(?:CONTRACTS|AKUMA|DEBTS)\b/u.test(lines[index - 1] ?? "");
          return (
            <View key={index} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingLeft: 4, paddingTop: afterHeader ? 3 : 6 }}>
              <Text style={{ ...p.monoSmall, color: boardMarkColor(mark, p), width: 11, textAlign: "center" }}>{mark}</Text>
              <Text selectable style={{ ...p.monoSmall, color: p.ink, flex: 1, minWidth: 0 }}>{row[2]}</Text>
            </View>
          );
        }
        const cont = /^(?: {5}| {2})(.*)$/u.exec(line);
        if (cont) {
          const content = cont[1]!;
          const extra = /^( +)/u.exec(content)?.[1]?.length ?? 0;
          const trimmed = content.slice(extra);
          if (extra === 0 && /^\[[ x!~?]\] /u.test(trimmed)) {
            const parts = trimmed.split(" · ");
            return (
              <Text key={index} selectable style={{ ...p.monoSmall, paddingLeft: 21 }}>
                {parts.map((part, partIndex) => {
                  const sep = partIndex > 0 ? <Text style={{ color: p.faint }}> · </Text> : null;
                  if (partIndex === 0) {
                    return (
                      <Text key={partIndex}>
                        {part.split("  ").map((item, itemIndex) => (
                          <Text key={itemIndex} style={{ color: checklistItemColor(item, p) }}>
                            {itemIndex > 0 ? "  " : ""}
                            {item}
                          </Text>
                        ))}
                      </Text>
                    );
                  }
                  const diff = /^(\+\d+) (-\d+)$/u.exec(part);
                  if (diff) {
                    return (
                      <Text key={partIndex}>
                        {sep}
                        <Text style={{ color: p.success }}>{diff[1]}</Text>
                        {" "}
                        <Text style={{ color: p.vermilion }}>{diff[2]}</Text>
                      </Text>
                    );
                  }
                  return (
                    <Text key={partIndex} style={{ color: p.faint }}>
                      {sep}
                      {part}
                    </Text>
                  );
                })}
              </Text>
            );
          }
          const alert = trimmed.startsWith("! ");
          const meta = /^(?:(?:kei|aku|debt)\/|(?:not )?watching \(\d+\)|\d+ watchers?\b|by aku\/)/u.test(trimmed);
          return (
            <Text key={index} selectable style={{ ...p.monoSmall, color: alert ? p.vermilion : meta ? p.faint : p.subject, paddingLeft: 21 + extra * 5 }}>
              {trimmed}
            </Text>
          );
        }
        if (line.startsWith("! ")) {
          return <Text key={index} selectable style={{ ...p.monoSmall, color: p.vermilion, paddingTop: 2 }}>{line}</Text>;
        }
        return <Text key={index} selectable style={{ ...p.monoSmall, color: p.muted }}>{line}</Text>;
      })}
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
  const hasBody = Boolean(data.body?.trim());
  const hasDrawerContent = Boolean(hasBody || data.prompt || data.summary || data.rows.length > 0 || data.error);
  const canExpand = Boolean(hasDrawerContent || data.subtitle || data.copyId);
  const useMarkdown = data.verb === "show" && data.status === "completed";
  const otherBadges = data.badges.filter(b => !badges.includes(b));
  const secondary = otherBadges.find(b => b.tone === "success" || b.tone === "danger" || b.tone === "warning");
  const preview = [secondary?.label, data.error ?? data.summary ?? data.subtitle].filter(Boolean).join(" · ");
  const metaLabel = data.subtitle ?? (data.copyId !== data.target ? data.copyId : null);
  const showMetaHeader = Boolean(metaLabel || data.copyId);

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
        {otherBadges.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {otherBadges.map((b, i) => <Text key={i} style={{ ...p.monoSmall, color: toneColor(b.tone, p) }}>{formatBadgeText(b)}</Text>)}
          </View>
        ) : null}
        {data.error && !data.body?.includes(data.error) ? <Text selectable style={{ ...p.uiSmall, color: p.vermilion }}>{data.error}</Text> : null}
        {!hasBody && data.summary && data.summary !== data.error && data.summary !== metaLabel ? <Text selectable style={{ ...p.ui, color: p.ink }}>{data.summary}</Text> : null}
        {data.rows.length > 0 ? (
          <View>
            {data.rows.map((row, index) => <DrawerRow key={`${row.label}-${index}`} row={row} p={p} ruled={index > 0} />)}
          </View>
        ) : null}
        {hasBody && data.body ? (
          <View style={{ gap: 4 }}>
            {data.verb !== "kanshi" ? <Text style={{ ...p.monoSmall, color: p.faint }}>Receipt</Text> : null}
            <InsetScrollBox
              maxHeight={data.verb === "kanshi" ? (layout.compact ? 300 : 440) : (layout.compact ? 200 : 280)}
              backgroundColor={p.insetBg}
              borderColor={p.divider}
              borderRadius={2}
              paddingHorizontal={8}
              paddingVertical={6}
              horizontal={!useMarkdown && data.verb !== "kanshi"}
            >
              {useMarkdown ? (
                <Markdown>{data.body}</Markdown>
              ) : data.verb === "kanshi" ? (
                <KanshiBoardBody text={data.body} p={p} />
              ) : (
                <Text selectable style={{ ...p.monoSmall, color: p.muted }}>{data.body}</Text>
              )}
            </InsetScrollBox>
          </View>
        ) : null}
        {data.prompt ? (
          <View style={{ gap: 4 }}>
            <Text style={{ ...p.monoSmall, color: p.faint }}>Input</Text>
            <InsetScrollBox maxHeight={layout.compact ? 140 : 200} backgroundColor={p.insetBg} borderColor={p.divider} borderRadius={2} paddingHorizontal={8} paddingVertical={6}>
              {data.verb === "bind" ? <Markdown>{data.prompt}</Markdown> : <Text selectable style={{ ...p.uiSmall, color: p.muted }}>{data.prompt}</Text>}
            </InsetScrollBox>
          </View>
        ) : null}
      </View>
    </DisclosureRow>
  );
}
