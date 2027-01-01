import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  useAgent,
  useWorkspace,
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginIconProps,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon } from "@getpaseo/plugin/client/ui";
import { fontWeights } from "@astrosheep/paseo-ui/theme";
import type { KanshiBoardData, KanshiCountsData } from "../shared/kanshi-rpc.js";
import { KanshiBoardView, type KanshiBoardFilter } from "./kanshi-board.js";
import type { KanshiBoardSnapshot, KanshiCountsSnapshot, KanshiStore } from "./kanshi-store.js";
import { buildPalette, flexText, rowChrome, SmallButton, type Palette } from "./palette.js";

export const KANSHI_PANEL_ID = "keiyaku-kanshi";

// Same currentColor brand stamp as the packaged provider icon.
const KEIYAKU_SEAL = { svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" fill-rule="evenodd" transform="rotate(-7 12 12)" d="M2.20 3.90 L4.00 1.90 L5.47 3.90 L7.26 1.90 L8.73 3.90 L10.53 1.90 L12.00 3.90 L13.80 1.90 L15.27 3.90 L17.06 1.90 L18.53 3.90 L20.33 1.90 L21.80 3.90 L21.80 20.10 L20.00 22.10 L18.53 20.10 L16.74 22.10 L15.27 20.10 L13.47 22.10 L12.00 20.10 L10.20 22.10 L8.73 20.10 L6.94 22.10 L5.47 20.10 L3.67 22.10 L2.20 20.10ZM18.18 13.89C18.4 13.89 18.47 13.85 18.47 13.72C18.47 13.6 18.43 13.46 17.85 12.98C17.27 12.5 17.05 12.33 16.92 12.33C16.77 12.33 16.57 12.57 15.79 13.64H12.25C12.29 13.41 12.33 13.16 12.36 12.91C12.83 12.8 12.94 12.72 12.94 12.54C12.94 12.39 12.76 12.26 12.03 12.1C14.03 11.24 14.9 9.74 15.21 7.12C15.46 7.02 15.57 6.95 15.6 6.79H16.32C16.28 7.97 16.12 9.54 16.04 9.9C15.88 10.61 15.68 10.79 15.21 10.84C14.86 10.88 14.55 10.88 13.92 10.86L13.89 11.01C14.83 11.32 14.94 11.56 15.03 12.14C15.08 12.41 15.16 12.46 15.41 12.46C15.83 12.46 16.51 12.33 16.92 11.94C17.41 11.49 17.54 11.05 17.7 10.28C17.79 9.79 17.86 8.46 17.9 7.61C18.34 7.37 18.47 7.27 18.47 7.13C18.47 7.01 18.41 6.86 17.86 6.36C17.27 5.83 17.14 5.77 17.01 5.77C16.88 5.77 16.76 5.83 16.17 6.54H14.9C13.79 6.54 12.87 6.51 12.04 6.43L12.17 6.9C12.58 6.86 13.03 6.83 13.53 6.8C13.49 8.06 13.34 9.34 12.81 10.48C12.54 11.08 12.15 11.59 11.68 12.03Q11.27 11.94 10.69 11.86L10.59 11.96C10.62 12.03 10.65 12.12 10.65 12.34C10.65 12.5 10.63 12.69 10.61 12.98C10.58 13.21 10.55 13.43 10.51 13.64H8.98C7.52 13.64 6.28 13.61 5.48 13.53L5.6 14C6.32 13.92 7.56 13.89 8.98 13.89H10.46C9.89 16.26 8.19 17.56 5.39 18.26L5.42 18.4C8.95 18.19 11.43 17.16 12.19 13.93C12.83 16.41 14.48 17.77 16.43 18.25C16.7 18.32 16.8 18.34 16.91 18.34C17.03 18.34 17.09 18.28 17.21 18C17.5 17.35 17.97 16.73 18.61 16.55V16.39C16.39 16.25 13.79 15.88 12.44 13.89ZM8.07 10.86C7.72 10.9 7.37 10.92 6.99 10.97C6.57 11.01 6.15 11.03 5.71 11.02L5.63 11.12C5.78 11.63 5.96 12.11 6.18 12.59C6.25 12.73 6.33 12.81 6.46 12.81C6.52 12.81 6.69 12.77 6.92 12.69C9.09 11.93 10.76 11.24 12.58 10.3L12.54 10.17C11.45 10.37 10.52 10.52 9.66 10.65V9.3H11.7C11.97 9.3 12.08 9.26 12.08 9.14C12.08 9.01 12.01 8.94 11.46 8.46C11.06 8.1 10.98 8.04 10.87 8.04C10.74 8.04 10.66 8.14 9.97 9.05H9.66V7.59H12.07C12.34 7.59 12.46 7.54 12.46 7.42C12.46 7.28 12.4 7.2 11.85 6.72C11.38 6.3 11.31 6.29 11.2 6.29C11.08 6.29 10.98 6.39 10.26 7.34H9.66V6.52C9.97 6.44 10.15 6.36 10.15 6.19C10.15 5.97 9.83 5.85 8 5.6L7.9 5.7C8.06 5.99 8.07 6.32 8.07 6.87V7.34C7.16 7.32 6.39 7.3 5.67 7.23L5.79 7.7C6.44 7.63 7.17 7.6 8.07 7.59V9.05C7.28 9.03 6.59 9.01 5.96 8.94L6.08 9.41C6.65 9.34 7.3 9.31 8.07 9.3Z"/></svg>` };

const NOOP = () => {};

function useKanshiCounts(store: KanshiStore, cwd: string): KanshiCountsSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => (cwd ? store.subscribeCounts(cwd, listener) : NOOP),
    [store, cwd],
  );
  const getSnapshot = useCallback(() => store.getCountsSnapshot(cwd), [store, cwd]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useKanshiBoard(
  store: KanshiStore,
  cwd: string,
): KanshiBoardSnapshot & { readonly pending: boolean; readonly refresh: () => void } {
  const subscribe = useCallback(
    (listener: () => void) => (cwd ? store.subscribeBoard(cwd, listener) : NOOP),
    [store, cwd],
  );
  const getSnapshot = useCallback(() => store.getBoardSnapshot(cwd), [store, cwd]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const refresh = useCallback(() => {
    if (cwd) store.refreshBoard(cwd);
  }, [store, cwd]);
  return {
    ...snapshot,
    pending: Boolean(cwd) && snapshot.data === undefined && snapshot.error === null,
    refresh,
  };
}

function useFreshnessLabel(updatedAt: number | null, fetching: boolean): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (updatedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [updatedAt]);
  if (fetching && updatedAt === null) return "loading…";
  if (updatedAt === null) return null;
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (seconds < 5) return "updated just now";
  if (seconds < 60) return `updated ${seconds}s ago`;
  return `updated ${Math.floor(seconds / 60)}m ago`;
}

function formatCapsuleLabel(counts: KanshiCountsData): string | null {
  const parts: string[] = [];
  if (counts.contracts > 0) parts.push(`${counts.contracts} kei`);
  if (counts.runningAkumas > 0) parts.push(`${counts.runningAkumas} live`);
  if (parts.length === 0 && counts.debts > 0) {
    parts.push(`${counts.debts} debt${counts.debts === 1 ? "" : "s"}`);
  }
  if (counts.issue) parts.push("!");
  return parts.length > 0 ? parts.join(" · ") : null;
}

function capsuleToneColor(counts: KanshiCountsData | undefined, p: Palette): string {
  return counts?.issue ? p.red : counts?.runningAkumas ? p.ink : p.muted;
}

type BoardState = ReturnType<typeof useKanshiBoard>;
const iconButtonStyle = { width: 20, height: 20, alignItems: "center", justifyContent: "center" } as const;
const ledgerFrame = { maxWidth: 860, width: "100%", alignSelf: "center" } as const;
const ledgerInset = (compact: boolean) => compact ? 12 : 18;

function RefreshButton({ board, p }: { board: BoardState; p: Palette }) {
  return (
    <SmallButton label="Refresh Kanshi board" disabled={board.fetching} onPress={board.refresh} style={iconButtonStyle}>
      <Icon name="RefreshCw" size={12} color={p.faint} />
    </SmallButton>
  );
}

function BoardHeader({ subtitle, p, actions }: { subtitle: string; p: Palette; actions?: ReactNode }) {
  return (
    <View>
      <View style={{ ...rowChrome(9), paddingTop: 14, paddingBottom: 11, borderBottomWidth: 1, borderBottomColor: p.rule }}>
        <Icon icon={KEIYAKU_SEAL} size={16} color={p.red} />
        <Text accessibilityRole="header" style={{ ...p.mincho, fontSize: 16, letterSpacing: 5, color: p.ink }}>監視</Text>
        <Text style={{ ...p.ledgerMono, fontWeight: fontWeights.medium, fontSize: 9, letterSpacing: 2.6, color: p.faint }}>KANSHI</Text>
        <Text numberOfLines={1} style={{ ...p.ledgerMono, ...flexText, textAlign: "right", letterSpacing: 0.2, color: p.faint }}>
          {subtitle}
        </Text>
        {actions ? <View style={rowChrome(9)}>{actions}</View> : null}
      </View>
      <View style={{ height: 0.5, marginTop: 3, backgroundColor: p.rule, opacity: 0.55 }} />
    </View>
  );
}

const boardTabs = [
  ["contracts", "Contracts", "契"], ["akumas", "Akuma", "悪"], ["debts", "Debts", "債"],
] as const;

function SectionFilterBar({
  board,
  active,
  onSelect,
  p,
  compact = false,
  rightSlot,
}: {
  board?: KanshiBoardData | undefined;
  active: KanshiBoardFilter;
  onSelect: (next: KanshiBoardFilter) => void;
  p: Palette;
  compact?: boolean;
  rightSlot?: ReactNode;
}) {
  const tabs: { id: KanshiBoardFilter; label: string; char: string; count?: number }[] = [{ id: "all", label: "All", char: "全" }];
  if (board) for (const [id, label, char] of boardTabs) {
    const section = board[id];
    const count = (id === "contracts" ? section.total || undefined : section.total) ?? section.rows.length;
    if (count > 0 || section.status === "unavailable") tabs.push({ id, label, char, count });
  }
  const showTabs = tabs.length > 2;
  if (!showTabs && !rightSlot) return null;

  return (
    <View style={{ ...rowChrome(8), justifyContent: "flex-end", paddingTop: compact ? 9 : 14 }}>
      {showTabs ? (
        <View style={{ ...rowChrome(compact ? 11 : 16), ...flexText }}>
          {tabs.map(({ id, label, char, count }) => {
            const selected = active === id;
            const color = selected ? p.ink : p.faint;
            return (
              <SmallButton key={id} label={label} onPress={() => onSelect(id)} pressedOpacity={0.65}
                style={{ ...rowChrome(4, "baseline"), paddingBottom: 4, borderBottomWidth: 1,
                  borderBottomColor: selected ? p.ink : "transparent" }}>
                <Text style={{ ...p.mincho, fontSize: 11, color: selected || id === "all" ? color : p.muted }}>{char}</Text>
                {count ? <Text style={{ ...p.ledgerMono, fontSize: 11, color }}>{count}</Text> : null}
              </SmallButton>
            );
          })}
        </View>
      ) : null}
      {rightSlot ? <View style={rowChrome(4)}>{rightSlot}</View> : null}
    </View>
  );
}

function renderBoardBody({ state: { cwd, board, filter, setFilter }, p, compact, popover = false, onOpenAgent }: {
  state: { cwd: string; board: BoardState; filter: KanshiBoardFilter; setFilter(filter: KanshiBoardFilter): void };
  p: Palette;
  compact: boolean;
  popover?: boolean;
  onOpenAgent?: ((agentId: string) => void) | undefined;
}) {
  return (
    <ScrollView
      style={popover ? { maxHeight: compact ? 500 : 520 } : { flex: 1 }}
      contentContainerStyle={{ ...ledgerFrame, paddingHorizontal: ledgerInset(compact), paddingBottom: 16 }}
    >
      {!cwd && !popover ? <Text style={{ ...p.ledgerMono, color: p.faint, paddingTop: 14 }}>no workspace directory</Text>
        : board.pending ? <Text style={{ ...p.ledgerMono, color: p.faint, paddingVertical: 14 }}>loading board…</Text>
        : board.error ? (
          <Text selectable style={{ ...p.ledgerMono, color: p.red, paddingVertical: 8 }}>! {board.error}</Text>
        ) : board.data ? (
          <KanshiBoardView board={board.data} p={p} compact={compact} filter={filter} onOpenAgent={onOpenAgent}
            {...(popover ? { clampTitles: true, debtPreviewLimit: 4, onShowAllDebts: () => setFilter("debts") } : {})} />
        ) : null}
    </ScrollView>
  );
}

export function createKeiyakuKanshiSurfaces(store: KanshiStore) {
  function useBoardSurface(workspaceId: PluginWorkspacePanelProps["workspaceId"], fallback = "") {
    const workspaceDir = useWorkspace(workspaceId, (ws) => ws.directory);
    const workspaceName = useWorkspace(workspaceId, (ws) => ws.title ?? ws.name);
    const cwd = workspaceDir ?? fallback;
    const board = useKanshiBoard(store, cwd);
    const [filter, setFilter] = useState<KanshiBoardFilter>("all");
    const freshness = useFreshnessLabel(board.updatedAt, board.fetching);
    return { cwd, board, filter, setFilter, subtitle: [workspaceName, freshness].filter(Boolean).join(" · ") };
  }

  function KanshiPopover({ workspaceId, agentId, theme, layout, close, navigation }:
    PluginComposerPillPopoverProps & Pick<PluginWorkspacePanelProps, "navigation">) {
    const p = useMemo(() => buildPalette(theme, layout.platform), [theme, layout.platform]);
    const agentCwd = useAgent(agentId, (agent) => agent.cwd);
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const state = useBoardSurface(workspaceId, agentCwd);
    const { board, filter, setFilter, subtitle } = state;

    const openPanel = useCallback(() => {
      close();
      workspaceLayout.open({ panelId: KANSHI_PANEL_ID });
    }, [close, workspaceLayout]);

    const compact = layout.compact;
    const actions = (
      <>
        <RefreshButton board={board} p={p} />
        <SmallButton label="Open Kanshi board panel" onPress={openPanel} style={iconButtonStyle}>
          <Icon name="ArrowUpRight" size={12} color={p.faint} />
        </SmallButton>
      </>
    );

    return (
      <View style={{ width: compact ? undefined : 540, maxWidth: "100%", backgroundColor: p.surface0 }}>
        <View style={{ paddingHorizontal: ledgerInset(compact) }}>
          <BoardHeader subtitle={subtitle} p={p} actions={compact ? undefined : actions} />
          <SectionFilterBar board={board.data} active={filter} onSelect={setFilter} p={p} compact={compact}
            rightSlot={compact ? actions : undefined} />
        </View>
        {renderBoardBody({ state, p, compact: layout.compact, popover: true,
          onOpenAgent: navigation ? (agentId) => { close(); navigation.openAgent({ agentId }); } : undefined })}
      </View>
    );
  }

  function KeiyakuComposerCapsule({ workspaceId, agentId, theme, layout, openPopover }: PluginComposerPillItemProps) {
    const p = useMemo(() => buildPalette(theme, layout.platform), [theme, layout.platform]);
    const workspaceDir = useWorkspace(workspaceId, (ws) => ws.directory);
    const agentCwd = useAgent(agentId, (agent) => agent.cwd);
    const cwd = workspaceDir ?? agentCwd ?? "";
    const { data: counts, error } = useKanshiCounts(store, cwd);
    const label = error !== undefined ? "!" : counts?.present ? formatCapsuleLabel(counts) : null;
    const sealColor = error !== undefined ? p.red : capsuleToneColor(counts, p);
    const CapsuleIcon = useMemo(() => function KeiyakuCapsuleIcon({ size }: PluginIconProps) {
      return <Icon icon={KEIYAKU_SEAL} size={Math.max(13, Math.min(15, size))} color={sealColor} />;
    }, [sealColor]);

    if (!cwd || !label) return null;

    return (
      <ComposerPill
        icon={CapsuleIcon}
        label={label}
        title={error ?? counts?.issue ?? "Keiyaku Kanshi"}
        onPress={() => openPopover(KanshiPopover)}
      />
    );
  }

  function KanshiWorkspacePanel({ workspaceId, theme, layout, navigation }: PluginWorkspacePanelProps) {
    const p = useMemo(() => buildPalette(theme, layout.platform), [theme, layout.platform]);
    const state = useBoardSurface(workspaceId);
    const { board, filter, setFilter, subtitle } = state;
    const onOpenAgent = useMemo(
      () => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined),
      [navigation],
    );

    return (
      <View style={{ flex: 1, backgroundColor: p.surface0 }}>
        <View style={{ ...ledgerFrame, paddingHorizontal: ledgerInset(layout.compact) }}>
          <BoardHeader subtitle={subtitle} p={p} actions={<RefreshButton board={board} p={p} />} />
          <SectionFilterBar board={board.data} active={filter} onSelect={setFilter} p={p} compact={layout.compact} />
        </View>
        {renderBoardBody({ state, p, compact: layout.compact, onOpenAgent })}
      </View>
    );
  }

  return { KeiyakuComposerCapsule, KanshiWorkspacePanel };
}
