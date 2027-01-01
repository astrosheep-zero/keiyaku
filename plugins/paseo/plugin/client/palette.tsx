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
const SEAL_SIZE = 16;
export const SEAL_GAP = 7;
export const SUMMARY_INSET = SEAL_SIZE + SEAL_GAP;
const SEAL_FONT_WEB = '"Hiragino Mincho ProN", "Songti SC", "Yu Mincho", serif';

export type Palette = ReturnType<typeof buildPalette>;

export function buildPalette(theme: PluginHostProps["theme"], platform: PluginPlatform | "macos") {
  const c = theme.colors;
  const dark = isDarkTheme(theme);
  const t = typography(theme, platform === "macos" ? "ios" : platform);
  const ink = c.foreground ?? (dark ? "#e9e5dc" : "#1b1917");
  const muted = c.foregroundMuted ?? (dark ? "#8a867d" : "#77716a");
  return {
    dark,
    surface0: c.surface0 ?? (dark ? "#131312" : "#f6f4ef"),
    drawerBg: c.surface1 ?? (dark ? "#1c1c1b" : "#faf9f6"),
    insetBg: c.surface2 ?? (dark ? "#151514" : "#f3f1ec"),
    subtleSurface: withAlpha(ink, dark ? 0.038 : 0.032),
    edge: c.border ?? (dark ? "rgba(255,252,245,0.1)" : "rgba(28,25,23,0.11)"),
    sealEdge: dark ? "rgba(255,252,245,0.2)" : "rgba(28,25,23,0.22)",
    divider: dark ? "rgba(255,252,245,0.08)" : "rgba(28,25,23,0.08)",
    ink,
    sub: withAlpha(ink, 0.8),
    muted,
    faint: withAlpha(muted, dark ? 0.62 : 0.66),
    rule: dark ? "rgba(233,229,220,0.55)" : "rgba(27,25,23,0.6)",
    hair: dark ? "rgba(233,229,220,0.075)" : "rgba(27,25,23,0.08)",
    red: dark ? "#d2543f" : "#b33a26",
    warn: dark ? "#bf9658" : "#8d6a35",
    success: c.statusSuccess ?? (dark ? "#6eab7d" : "#3d6e49"),
    warning: c.statusWarning ?? (dark ? "#bd9462" : "#80603a"),
    ui: t.base,
    uiSmall: t.sm,
    mono: t.mono,
    monoSmall: t.monoSm,
    ledgerMono: { ...t.monoSm, fontSize: 10.5, lineHeight: 14, letterSpacing: 0 },
    mincho: {
      fontFamily: platform === "web" ? SEAL_FONT_WEB : platform === "ios" || platform === "macos" ? "HiraMinProN-W6" : "serif",
      fontWeight: fontWeights.semibold,
    },
  };
}

export function toneColor(tone: KeiyakuTone | null, p: Palette): string {
  if (tone === "success") return p.success;
  if (tone === "warning") return p.warning;
  if (tone === "danger") return p.red;
  return tone === "accent" ? p.muted : p.faint;
}

export function SealStamp({ char, color, filled = false, p }: {
  char: string; color: string; filled?: boolean; p: Palette;
}) {
  const accented = color !== p.muted && color !== p.faint;
  return (
    <View style={{
      width: SEAL_SIZE, height: SEAL_SIZE, borderRadius: 2.5, borderWidth: 0.75,
      borderColor: filled || accented ? withAlpha(color, p.dark ? 0.62 : 0.56) : p.sealEdge,
      backgroundColor: filled ? withAlpha(color, p.dark ? 0.18 : 0.11) : "transparent",
      alignItems: "center", justifyContent: "center", flexShrink: 0,
    }}>
      <Text style={{ ...p.mincho, fontSize: 10, lineHeight: 12, fontWeight: filled ? fontWeights.semibold : fontWeights.medium, color }}>
        {char}
      </Text>
    </View>
  );
}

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
  tone?: "faint" | "muted" | "warn";
}) {
  const { copied, copy } = useCopyFeedback(1200);
  const color = copied ? p.ink : p[tone];
  return (
    <SmallButton label={copied ? `Copied ${value}` : `Copy ${value}`} onPress={() => { void copy(value, value); }}
      style={{ ...rowChrome(3), flexShrink: 1, minWidth: 0 }}>
      {copied ? <Icon name="Check" size={10} color={p.ink} /> : null}
      <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...p.ledgerMono, color }}>
        {copied ? "copied" : (label ?? value)}
      </Text>
    </SmallButton>
  );
}
