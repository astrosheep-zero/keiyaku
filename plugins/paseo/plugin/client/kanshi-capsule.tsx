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
import { bottomRule, buildPalette, flexText, rowChrome, SealStamp, SmallButton, type Palette } from "./palette.js";

export const KANSHI_PANEL_ID = "keiyaku-kanshi";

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

function capsuleToneColor(counts: KanshiCountsData, p: Palette): string {
  if (counts.issue) return p.vermilion;
  if (counts.runningAkumas > 0) return p.success;
  if (counts.contracts > 0) return p.warning;
  return p.muted;
}

type BoardState = ReturnType<typeof useKanshiBoard>;
const iconButtonStyle = { paddingHorizontal: 5, paddingVertical: 3, borderRadius: 4 };

function RefreshButton({ board, p, compact }: { board: BoardState; p: Palette; compact?: boolean }) {
  return (
    <SmallButton label="Refresh Kanshi board" disabled={board.fetching} onPress={board.refresh}
      style={compact ? { ...iconButtonStyle, paddingVertical: 4 } : { ...rowChrome(0), ...iconButtonStyle }}>
      <Icon name="RefreshCw" size={12} color={p.muted} />
    </SmallButton>
  );
}

function BoardHeader({ title, subtitle, p, actions }: { title: string; subtitle: string; p: Palette; actions: ReactNode }) {
  return (
    <View style={{ ...rowChrome(10), ...bottomRule(p), justifyContent: "space-between", paddingHorizontal: 14, paddingVertical: 9, backgroundColor: p.drawerBg }}>
      <View style={{ ...rowChrome(8), ...flexText }}>
        <SealStamp char="監" color={p.ink} p={p} />
        <Text numberOfLines={1} style={{ ...p.ui, fontWeight: fontWeights.semibold, color: p.ink }}>{title}</Text>
        {subtitle ? <Text numberOfLines={1} style={{ ...p.monoSmall, color: p.faint, ...flexText }}>{subtitle}</Text> : null}
      </View>
      <View style={{ ...rowChrome(6), flexShrink: 0 }}>{actions}</View>
    </View>
  );
}

function SectionFilterBar({
  board,
  active,
  onSelect,
  p,
  compact = false,
  fallbackLabel,
  rightSlot,
}: {
  board?: KanshiBoardData | undefined;
  active: KanshiBoardFilter;
  onSelect: (next: KanshiBoardFilter) => void;
  p: Palette;
  compact?: boolean;
  fallbackLabel?: string | null;
  rightSlot?: ReactNode;
}) {
  const tabs: { id: KanshiBoardFilter; label: string; count?: number }[] = [{ id: "all", label: "All" }];
  if (board) for (const [id, label] of [["contracts", "Contracts"], ["akumas", "Akuma"], ["debts", "Debts"]] as const) {
    const section = board[id];
    const count = (id === "contracts" ? section.total || undefined : section.total) ?? section.rows.length;
    if (count > 0 || section.status === "unavailable") tabs.push({ id, label, count });
  }

  const showTabs = tabs.length > 2;
  if (!showTabs && !rightSlot) return null;

  return (
    <View style={{ ...rowChrome(8), ...bottomRule(p), justifyContent: "space-between", paddingHorizontal: compact ? 12 : 14, backgroundColor: p.surface0 }}>
      {showTabs ? (
        <View style={{ ...rowChrome(compact ? 11 : 14), ...flexText }}>
          {tabs.map((tab) => {
            const selected = active === tab.id;
            return (
              <SmallButton key={tab.id} label={tab.label} onPress={() => onSelect(tab.id)} pressedOpacity={0.65}
                style={{ ...rowChrome(4, "baseline"), paddingTop: 7, paddingBottom: 6, borderBottomWidth: 1.5, borderBottomColor: selected ? p.ink : "transparent" }}>
                <Text style={{ ...p.uiSmall, fontWeight: selected ? fontWeights.semibold : fontWeights.regular, color: selected ? p.ink : p.muted }}>
                  {tab.label}
                </Text>
                {tab.count !== undefined && tab.count > 0 ? (
                  <Text style={{ ...p.monoSmall, color: selected ? p.muted : p.faint }}>{tab.count}</Text>
                ) : null}
              </SmallButton>
            );
          })}
        </View>
      ) : (
        <Text
          numberOfLines={1}
          style={{ ...p.monoSmall, color: p.faint, flex: 1, minWidth: 0, paddingVertical: 7 }}
        >
          {fallbackLabel ?? ""}
        </Text>
      )}
      {rightSlot ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>{rightSlot}</View>
      ) : null}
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
      contentContainerStyle={popover
        ? { paddingHorizontal: compact ? 12 : 14, paddingVertical: compact ? 8 : 10 }
        : { paddingHorizontal: compact ? 14 : 24, paddingVertical: compact ? 12 : 18, maxWidth: 860, width: "100%", alignSelf: "center" }}
    >
      {!cwd && !popover ? <Text style={{ ...p.monoSmall, color: p.faint }}>no workspace directory</Text>
        : board.pending ? <Text style={{ ...p.monoSmall, color: p.faint, paddingVertical: popover ? 14 : undefined }}>loading board…</Text>
        : board.error ? (
          <Text selectable style={{ ...p.monoSmall, color: p.vermilion, paddingVertical: popover ? 8 : undefined }}>! {board.error}</Text>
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
        <RefreshButton board={board} p={p} compact={compact} />
        <SmallButton label="Open Kanshi board panel" onPress={openPanel} style={compact
          ? { ...iconButtonStyle, paddingVertical: 4 }
          : { ...rowChrome(3), ...iconButtonStyle, paddingHorizontal: 6 }}>
          {compact ? null : <Text style={{ ...p.uiSmall, fontWeight: fontWeights.medium, color: p.ink }}>Board</Text>}
          <Icon name="ArrowUpRight" size={compact ? 13 : 12} color={p.muted} />
        </SmallButton>
      </>
    );

    return (
      <View style={{ width: compact ? undefined : 540, maxWidth: "100%", backgroundColor: p.surface0 }}>
        {compact ? null : <BoardHeader title="Kanshi" subtitle={subtitle} p={p} actions={actions} />}
        {compact || board.data ? (
          <SectionFilterBar board={board.data} active={filter} onSelect={setFilter} p={p} compact={compact}
            fallbackLabel={subtitle} rightSlot={compact ? actions : undefined} />
        ) : null}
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
    const sealColor = error !== undefined ? p.vermilion : counts ? capsuleToneColor(counts, p) : p.muted;
    const filled = error !== undefined || Boolean(counts && (counts.runningAkumas > 0 || counts.issue));

    const CapsuleIcon = useMemo(
      () =>
        function KeiyakuCapsuleIcon({ size }: PluginIconProps) {
          return (
            <SealStamp
              char="契"
              color={sealColor}
              filled={filled}
              size={Math.max(13, Math.min(15, size))}
              radius={3}
              p={p}
            />
          );
        },
      [sealColor, filled, p],
    );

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
        <BoardHeader title="Keiyaku Kanshi" subtitle={subtitle} p={p} actions={<RefreshButton board={board} p={p} />} />
        {board.data ? (
          <View style={{ maxWidth: 860, width: "100%", alignSelf: "center" }}>
            <SectionFilterBar board={board.data} active={filter} onSelect={setFilter} p={p} />
          </View>
        ) : null}
        {renderBoardBody({ state, p, compact: layout.compact, onOpenAgent })}
      </View>
    );
  }

  return { KeiyakuComposerCapsule, KanshiWorkspacePanel };
}
