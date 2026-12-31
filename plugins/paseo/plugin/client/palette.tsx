import type { ComponentProps, ReactNode } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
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

export type Palette = ReturnType<typeof buildPalette>;

export function buildPalette(theme: PluginHostProps["theme"], platform: PluginPlatform) {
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
        ...center,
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
    ...center,
    flexShrink: 0,
  };

  const dot = mark === "●" || mark === "⧗";
  const color = mark === "●" || mark === "✓" ? p.success
    : mark === "⧗" || mark === "?" || mark === "‖" ? p.warning
    : mark === "!" || mark === "✗" || mark === "×" ? p.vermilion : mark === "○" ? p.muted : p.faint;
  const dotSize = mark === "●" ? 4.5 : 4;
  const ringAlpha = mark === "●" ? (p.dark ? 0.48 : 0.42)
    : mark === "⧗" ? (p.dark ? 0.52 : 0.46) : (p.dark ? 0.55 : 0.52);
  const bar = { width: 1.5, height: 7.5, borderRadius: 0.75, backgroundColor: color };
  return (
    <View style={box}>
      {dot || mark === "○" ? (
        <View style={{ ...(dot ? center : {}), ...circle(dot ? 9 : 7), borderWidth: dot ? 0.75 : 1, borderColor: withAlpha(color, ringAlpha) }}>
          {dot ? <View style={{ ...circle(dotSize), backgroundColor: color }} /> : null}
        </View>
      ) : mark === "‖" ? (
        <View style={rowChrome(2)}><View style={bar} /><View style={bar} /></View>
      ) : (
        <Text style={{ ...p.monoSmall, fontWeight: fontWeights.semibold, color, textAlign: "center" }}>{mark}</Text>
      )}
    </View>
  );
}

const center = { alignItems: "center", justifyContent: "center" } as const;
const circle = (size: number) => ({ width: size, height: size, borderRadius: size / 2 });
export const flexText = { flex: 1, minWidth: 0 };
export const rowChrome = (gap: number, alignItems: ViewStyle["alignItems"] = "center"): ViewStyle =>
  ({ flexDirection: "row", alignItems, gap });
export const topRule = (p: Palette, ruled: boolean, width = hairlineWidth) =>
  ({ borderTopWidth: ruled ? width : 0, borderTopColor: p.divider });
export const bottomRule = (p: Palette, width = hairlineWidth) =>
  ({ borderBottomWidth: width, borderBottomColor: p.divider });

type ButtonProps = Pick<ComponentProps<typeof Pressable>, "onPress" | "disabled" | "hitSlop"> & {
  label: string;
  style: ViewStyle;
  pressedOpacity?: number;
  children: ReactNode;
};

export function SmallButton({ label, onPress, disabled, hitSlop: target = hitSlop, style, pressedOpacity = 0.55, children }: ButtonProps) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={disabled} hitSlop={target}
      style={({ pressed }) => ({ ...style, opacity: disabled ? 0.45 : pressed ? pressedOpacity : 1 })}>
      {children}
    </Pressable>
  );
}

const pillChrome = {
  gate: { x: 5.5, y: 1, fill: [0.14, 0.09], edge: [0.34, 0.28] },
  pending: { x: 5, y: 0.5, fill: [0.16, 0.12], edge: [0.35, 0.30] },
  watching: { x: 5, y: 0.5, fill: [0.14, 0.10], edge: [0.32, 0.26] },
  priority: { x: 4.5, y: 0.5, fill: [0.16, 0.11], edge: [0.36, 0.30] },
} as const;

export function Pill({ p, color, kind = "gate", outlined = false, label, children }: {
  p: Palette; color: string; kind?: keyof typeof pillChrome; outlined?: boolean; label?: string; children?: ReactNode;
}) {
  const { x, y, fill, edge } = pillChrome[kind];
  const theme = p.dark ? 0 : 1;
  const priority = kind === "priority";
  return (
    <View style={{
      backgroundColor: outlined ? "transparent" : withAlpha(color, fill[theme]),
      borderWidth: hairlineWidth, borderColor: outlined ? p.edge : withAlpha(color, edge[theme]),
      borderRadius: 3.5, paddingHorizontal: x, paddingVertical: y,
      ...(priority ? { marginTop: 1.5, flexShrink: 0 } : {}),
    }}>
      {label === undefined ? children : (
        <Text style={{ ...p.monoSmall, color: outlined ? p.faint : color, ...(priority ? { fontWeight: fontWeights.semibold } : {}) }}>
          {label}
        </Text>
      )}
    </View>
  );
}

export function SectionHeader({ p, style, rule, trailing, children }: {
  p: Palette; style?: ViewStyle; rule?: boolean; trailing?: ReactNode; children: ReactNode;
}) {
  return (
    <View style={{ ...rowChrome(8), justifyContent: rule ? undefined : "space-between", ...style }}>
      {children}
      {rule ? <View style={{ flex: 1, height: hairlineWidth, backgroundColor: p.divider }} /> : null}
      {trailing}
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
    <SmallButton label={copied ? `Copied ${value}` : `Copy ${value}`} onPress={() => { void copy(value, value); }}
      style={{ ...rowChrome(3), flexShrink: 1, minWidth: 0 }}>
      {copied ? <Icon name="Check" size={10} color={p.success} /> : null}
      <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...p.monoSmall, color }}>
        {copied ? "copied" : (label ?? value)}
      </Text>
    </SmallButton>
  );
}

export { hairlineWidth };
