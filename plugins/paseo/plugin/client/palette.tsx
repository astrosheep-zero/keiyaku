import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCopyFeedback } from "@astrosheep/paseo-ui/primitives";
import {
  fontWeights,
  hairlineWidth,
  hitSlop,
  isDarkTheme,
  typography,
  withAlpha,
  type PluginPlatform,
  type TypographyStyle,
} from "@astrosheep/paseo-ui/theme";
import type { KeiyakuArchetype, KeiyakuTone } from "../shared/timeline-tool.js";

export const SEAL_CHAR: Record<KeiyakuArchetype, string> = { gate: "契", dispatch: "悪", observe: "監", debt: "債" };
export const SEAL_SIZE = 16;
export const SEAL_GAP = 7;
export const SUMMARY_INSET = SEAL_SIZE + SEAL_GAP;
export const MARK_COLUMN = 14;
export const MARK_GAP = 7;
export const ROW_CONTENT_INSET = MARK_COLUMN + MARK_GAP;
const SEAL_FONT_WEB = '"Hiragino Mincho ProN", "Songti SC", "Yu Mincho", "PingFang SC", serif';

export interface Palette {
  dark: boolean;
  surface0: string;
  drawerBg: string;
  insetBg: string;
  subtleSurface: string;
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

export function buildPalette(theme: PluginTheme, platform: PluginPlatform): Palette {
  const c = theme.colors;
  const dark = isDarkTheme(theme);
  const t = typography(theme, platform);
  const ink = c.foreground ?? (dark ? "#e5e3dd" : "#1f1c19");
  const muted = c.foregroundMuted ?? (dark ? "#88847c" : "#706b62");
  return {
    dark,
    surface0: c.surface0 ?? (dark ? "#161615" : "#ffffff"),
    drawerBg: c.surface1 ?? (dark ? "#1c1c1b" : "#faf9f6"),
    insetBg: c.surface2 ?? (dark ? "#151514" : "#f3f1ec"),
    subtleSurface: withAlpha(ink, dark ? 0.038 : 0.032),
    edge: c.border ?? (dark ? "rgba(255,252,245,0.1)" : "rgba(28,25,23,0.11)"),
    sealEdge: dark ? "rgba(255,252,245,0.2)" : "rgba(28,25,23,0.22)",
    divider: dark ? "rgba(255,252,245,0.08)" : "rgba(28,25,23,0.08)",
    ink,
    subject: withAlpha(ink, 0.84),
    muted,
    faint: withAlpha(muted, dark ? 0.68 : 0.74),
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

export function toneColor(tone: KeiyakuTone | null, p: Palette): string {
  if (tone === "success") return p.success;
  if (tone === "warning") return p.warning;
  if (tone === "danger") return p.vermilion;
  return tone === "accent" ? p.muted : p.faint;
}

export function SealStamp({
  char,
  color,
  filled = false,
  size = SEAL_SIZE,
  radius = 2.5,
  p,
}: {
  char: string;
  color: string;
  filled?: boolean;
  size?: number;
  radius?: number;
  p: Palette;
}) {
  const accented = color !== p.muted && color !== p.faint;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        borderWidth: 0.75,
        borderColor: filled || accented ? withAlpha(color, p.dark ? 0.62 : 0.56) : p.sealEdge,
        backgroundColor: filled ? withAlpha(color, p.dark ? 0.18 : 0.11) : "transparent",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          fontFamily: p.sealFont,
          fontSize: Math.max(9, Math.round(size * 0.62)),
          lineHeight: Math.max(10, Math.round(size * 0.75)),
          fontWeight: filled ? fontWeights.semibold : fontWeights.medium,
          color,
        }}
      >
        {char}
      </Text>
    </View>
  );
}

/** Optically centered vector status marks aligned to UI line cap-height without Unicode baseline jitter. */
export function StatusMark({ mark, p }: { mark: string; p: Palette }) {
  const slotHeight = p.ui.lineHeight ?? 19.5;
  const box = {
    width: MARK_COLUMN,
    height: slotHeight,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    flexShrink: 0,
  };

  if (mark === "●") {
    return (
      <View style={box}>
        <View
          style={{
            width: 9,
            height: 9,
            borderRadius: 4.5,
            borderWidth: 0.75,
            borderColor: withAlpha(p.success, p.dark ? 0.48 : 0.42),
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ width: 4.5, height: 4.5, borderRadius: 2.25, backgroundColor: p.success }} />
        </View>
      </View>
    );
  }

  if (mark === "⧗") {
    return (
      <View style={box}>
        <View
          style={{
            width: 9,
            height: 9,
            borderRadius: 4.5,
            borderWidth: 0.75,
            borderColor: withAlpha(p.warning, p.dark ? 0.52 : 0.46),
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: p.warning }} />
        </View>
      </View>
    );
  }

  if (mark === "○") {
    return (
      <View style={box}>
        <View
          style={{
            width: 7,
            height: 7,
            borderRadius: 3.5,
            borderWidth: 1,
            borderColor: withAlpha(p.muted, p.dark ? 0.55 : 0.52),
          }}
        />
      </View>
    );
  }

  if (mark === "‖") {
    return (
      <View style={box}>
        <View style={{ flexDirection: "row", gap: 2, alignItems: "center" }}>
          <View style={{ width: 1.5, height: 7.5, borderRadius: 0.75, backgroundColor: p.warning }} />
          <View style={{ width: 1.5, height: 7.5, borderRadius: 0.75, backgroundColor: p.warning }} />
        </View>
      </View>
    );
  }

  const color =
    mark === "✓" ? p.success : mark === "?" ? p.warning : mark === "!" || mark === "✗" || mark === "×" ? p.vermilion : p.faint;
  return (
    <View style={box}>
      <Text style={{ ...p.monoSmall, fontWeight: fontWeights.semibold, color, textAlign: "center" }}>{mark}</Text>
    </View>
  );
}

/** One-tap copyable canonical ID chip that flashes inline confirmation and triggers Paseo's clipboard toast. */
export function CopyableId({
  value,
  label,
  p,
  tone = "faint",
}: {
  value: string;
  label?: string | undefined;
  p: Palette;
  tone?: "faint" | "muted" | "warning";
}) {
  const { copied, copy } = useCopyFeedback(1200);
  const color = copied ? p.success : tone === "warning" ? p.warning : tone === "muted" ? p.muted : p.faint;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={copied ? `Copied ${value}` : `Copy ${value}`}
      hitSlop={hitSlop}
      onPress={() => {
        void copy(value, value);
      }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        flexShrink: 1,
        minWidth: 0,
        opacity: pressed ? 0.55 : 1,
      })}
    >
      {copied ? <Icon name="Check" size={10} color={p.success} /> : null}
      <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...p.monoSmall, color }}>
        {copied ? "copied" : (label ?? value)}
      </Text>
    </Pressable>
  );
}

export { hairlineWidth, hitSlop };
