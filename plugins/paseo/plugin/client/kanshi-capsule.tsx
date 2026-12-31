import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  useAgent,
  useRpc,
  useSubscription,
  useWorkspace,
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginIconProps,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon } from "@getpaseo/plugin/client/ui";
import { fontWeights } from "@astrosheep/paseo-ui/theme";
import {
  kanshiBoardRpc,
  kanshiCountsSubscription,
  type CountsEvent,
  type KanshiBoardData,
  type KanshiCountsData,
} from "../shared/kanshi-rpc.js";
import { KanshiBoardView, type KanshiBoardFilter } from "./kanshi-board.js";
import { buildPalette, hairlineWidth, hitSlop, SealStamp, type Palette } from "./palette.js";

export const KANSHI_PANEL_ID = "keiyaku-kanshi";

interface PollState<T> {
  data: T | undefined;
  error: string | null;
  pending: boolean;
  fetching: boolean;
  updatedAt: number | null;
  refresh: () => void;
}

function usePolledRpc<T>(
  cwd: string,
  fetcher: (input: { cwd: string }) => Promise<T>,
  intervalMs: number,
): PollState<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [loadedCwd, setLoadedCwd] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const refresh = useCallback(() => {
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!cwd) {
      setData(undefined);
      setError(null);
      setFetching(false);
      setLoadedCwd(null);
      setUpdatedAt(null);
      return;
    }
    let cancelled = false;
    let inFlight = false;

    const run = async () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      setFetching(true);
      try {
        const result = await fetcherRef.current({ cwd });
        if (!cancelled) {
          setData(result);
          setError(null);
          setLoadedCwd(cwd);
          setUpdatedAt(Date.now());
        }
      } catch (cause: unknown) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
          setLoadedCwd(cwd);
        }
      } finally {
        inFlight = false;
        if (!cancelled) setFetching(false);
      }
    };

    void run();
    const timer = setInterval(() => {
      void run();
    }, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [cwd, intervalMs, tick]);

  return {
    data: loadedCwd === cwd ? data : undefined,
    error: loadedCwd === cwd ? error : null,
    pending: Boolean(cwd) && loadedCwd !== cwd,
    fetching,
    updatedAt: loadedCwd === cwd ? updatedAt : null,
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

function BoardHeader({
  title,
  subtitle,
  p,
  fetching,
  onRefresh,
  extraAction,
}: {
  title: string;
  subtitle?: string | null;
  p: Palette;
  fetching: boolean;
  onRefresh: () => void;
  extraAction?: ReactNode;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 9,
        backgroundColor: p.drawerBg,
        borderBottomWidth: hairlineWidth,
        borderBottomColor: p.divider,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
        <SealStamp char="監" color={p.ink} p={p} />
        <Text numberOfLines={1} style={{ ...p.ui, fontWeight: fontWeights.semibold, color: p.ink }}>
          {title}
        </Text>
        {subtitle ? (
          <Text numberOfLines={1} style={{ ...p.monoSmall, color: p.faint, flex: 1, minWidth: 0 }}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh Kanshi board"
          hitSlop={hitSlop}
          disabled={fetching}
          onPress={onRefresh}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 5,
            paddingVertical: 3,
            borderRadius: 4,
            opacity: fetching ? 0.45 : pressed ? 0.55 : 1,
          })}
        >
          <Icon name="RefreshCw" size={12} color={p.muted} />
        </Pressable>
        {extraAction}
      </View>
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
  const contractCount = board ? board.contracts.total || board.contracts.rows.length : 0;
  const akumaCount = board ? (board.akumas.total ?? board.akumas.rows.length) : 0;
  const debtCount = board ? (board.debts.total ?? board.debts.rows.length) : 0;

  const tabs: { id: KanshiBoardFilter; label: string; count?: number }[] = [{ id: "all", label: "All" }];
  if (board && (contractCount > 0 || board.contracts.status === "unavailable")) {
    tabs.push({ id: "contracts", label: "Contracts", count: contractCount });
  }
  if (board && (akumaCount > 0 || board.akumas.status === "unavailable")) {
    tabs.push({ id: "akumas", label: "Akuma", count: akumaCount });
  }
  if (board && (debtCount > 0 || board.debts.status === "unavailable")) {
    tabs.push({ id: "debts", label: "Debts", count: debtCount });
  }

  const showTabs = tabs.length > 2;
  if (!showTabs && !rightSlot) return null;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingHorizontal: compact ? 12 : 14,
        borderBottomWidth: hairlineWidth,
        borderBottomColor: p.divider,
        backgroundColor: p.surface0,
      }}
    >
      {showTabs ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 11 : 14, flex: 1, minWidth: 0 }}>
          {tabs.map((tab) => {
            const selected = active === tab.id;
            return (
              <Pressable
                key={tab.id}
                accessibilityRole="button"
                accessibilityLabel={tab.label}
                hitSlop={hitSlop}
                onPress={() => onSelect(tab.id)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "baseline",
                  gap: 4,
                  paddingTop: 7,
                  paddingBottom: 6,
                  borderBottomWidth: 1.5,
                  borderBottomColor: selected ? p.ink : "transparent",
                  opacity: pressed ? 0.65 : 1,
                })}
              >
                <Text
                  style={{
                    ...p.uiSmall,
                    fontWeight: selected ? fontWeights.semibold : fontWeights.regular,
                    color: selected ? p.ink : p.muted,
                  }}
                >
                  {tab.label}
                </Text>
                {tab.count !== undefined && tab.count > 0 ? (
                  <Text style={{ ...p.monoSmall, color: selected ? p.muted : p.faint }}>{tab.count}</Text>
                ) : null}
              </Pressable>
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

function KanshiPopover({ workspaceId, agentId, theme, layout, close, navigation }:
  PluginComposerPillPopoverProps & Pick<PluginWorkspacePanelProps, "navigation">) {
  const p = useMemo(() => buildPalette(theme, layout.platform), [theme, layout.platform]);
  const workspaceDir = useWorkspace(workspaceId, (ws) => ws.directory);
  const workspaceName = useWorkspace(workspaceId, (ws) => ws.title ?? ws.name);
  const agentCwd = useAgent(agentId, (agent) => agent.cwd);
  const cwd = workspaceDir ?? agentCwd ?? "";
  const fetchBoard = useRpc(kanshiBoardRpc);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const board = usePolledRpc(cwd, fetchBoard, 15_000);
  const [filter, setFilter] = useState<KanshiBoardFilter>("all");
  const freshness = useFreshnessLabel(board.updatedAt, board.fetching);

  const openPanel = useCallback(() => {
    close();
    workspaceLayout.open({ panelId: KANSHI_PANEL_ID });
  }, [close, workspaceLayout]);

  const compactActions = (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Refresh Kanshi board"
        hitSlop={hitSlop}
        disabled={board.fetching}
        onPress={board.refresh}
        style={({ pressed }) => ({
          paddingHorizontal: 5,
          paddingVertical: 4,
          borderRadius: 4,
          opacity: board.fetching ? 0.45 : pressed ? 0.55 : 1,
        })}
      >
        <Icon name="RefreshCw" size={12} color={p.muted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Open Kanshi board panel"
        hitSlop={hitSlop}
        onPress={openPanel}
        style={({ pressed }) => ({
          paddingHorizontal: 5,
          paddingVertical: 4,
          borderRadius: 4,
          opacity: pressed ? 0.55 : 1,
        })}
      >
        <Icon name="ArrowUpRight" size={13} color={p.muted} />
      </Pressable>
    </>
  );

  return (
    <View style={{ width: layout.compact ? undefined : 540, maxWidth: "100%", backgroundColor: p.surface0 }}>
      {layout.compact ? (
        <SectionFilterBar
          board={board.data}
          active={filter}
          onSelect={setFilter}
          p={p}
          compact
          fallbackLabel={[workspaceName, freshness].filter(Boolean).join(" · ")}
          rightSlot={compactActions}
        />
      ) : (
        <>
          <BoardHeader
            title="Kanshi"
            subtitle={[workspaceName, freshness].filter(Boolean).join(" · ")}
            p={p}
            fetching={board.fetching}
            onRefresh={board.refresh}
            extraAction={
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Kanshi board panel"
                hitSlop={hitSlop}
                onPress={openPanel}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingHorizontal: 6,
                  paddingVertical: 3,
                  borderRadius: 4,
                  opacity: pressed ? 0.55 : 1,
                })}
              >
                <Text style={{ ...p.uiSmall, fontWeight: fontWeights.medium, color: p.ink }}>Board</Text>
                <Icon name="ArrowUpRight" size={12} color={p.muted} />
              </Pressable>
            }
          />
          {board.data ? (
            <SectionFilterBar board={board.data} active={filter} onSelect={setFilter} p={p} />
          ) : null}
        </>
      )}
      <ScrollView
        style={{ maxHeight: layout.compact ? 500 : 520 }}
        contentContainerStyle={{ paddingHorizontal: layout.compact ? 12 : 14, paddingVertical: layout.compact ? 8 : 10 }}
      >
        {board.pending ? (
          <Text style={{ ...p.monoSmall, color: p.faint, paddingVertical: 14 }}>loading board…</Text>
        ) : board.error ? (
          <Text selectable style={{ ...p.monoSmall, color: p.vermilion, paddingVertical: 8 }}>
            ! {board.error}
          </Text>
        ) : board.data ? (
          <KanshiBoardView
            board={board.data}
            p={p}
            compact={layout.compact}
            filter={filter}
            clampTitles
            debtPreviewLimit={4}
            onShowAllDebts={() => setFilter("debts")}
            onOpenAgent={navigation ? (agentId) => { close(); navigation.openAgent({ agentId }); } : undefined}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}

export function KeiyakuComposerCapsule({ workspaceId, agentId, ...props }: PluginComposerPillItemProps) {
  const workspaceDir = useWorkspace(workspaceId, (ws) => ws.directory);
  const agentCwd = useAgent(agentId, (agent) => agent.cwd);
  const cwd = workspaceDir ?? agentCwd ?? "";
  return cwd ? <CountsPill key={cwd} cwd={cwd} {...props} /> : null;
}

function CountsPill({ cwd, theme, layout, openPopover }:
  Pick<PluginComposerPillItemProps, "theme" | "layout" | "openPopover"> & { cwd: string }) {
  const p = useMemo(() => buildPalette(theme, layout.platform), [theme, layout.platform]);
  const [event, setEvent] = useState<CountsEvent>();
  const subscription = useSubscription(kanshiCountsSubscription, { cwd }, setEvent);
  const [previousStatus, setPreviousStatus] = useState(subscription.status);
  if (previousStatus !== subscription.status) {
    setPreviousStatus(subscription.status);
    // Drop the previous handle's value. The new handle can push before ready.
    if (previousStatus === "live") setEvent(undefined);
  }
  const counts = subscription.status === "live" && event && "present" in event ? event : undefined;
  const error = subscription.status === "error" ? subscription.error.message
    : subscription.status === "closed" ? "Kanshi subscription closed"
    : subscription.status === "live" && event && "error" in event ? event.error : undefined;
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

  if (!label) return null;

  return (
    <ComposerPill
      icon={CapsuleIcon}
      label={label}
      title={error ?? counts?.issue ?? "Keiyaku Kanshi"}
      onPress={() => openPopover(KanshiPopover)}
    />
  );
}

export function KanshiWorkspacePanel({ workspaceId, theme, layout, navigation }: PluginWorkspacePanelProps) {
  const p = useMemo(() => buildPalette(theme, layout.platform), [theme, layout.platform]);
  const workspaceDir = useWorkspace(workspaceId, (ws) => ws.directory);
  const workspaceName = useWorkspace(workspaceId, (ws) => ws.title ?? ws.name);
  const cwd = workspaceDir ?? "";
  const fetchBoard = useRpc(kanshiBoardRpc);
  const board = usePolledRpc(cwd, fetchBoard, 15_000);
  const [filter, setFilter] = useState<KanshiBoardFilter>("all");
  const freshness = useFreshnessLabel(board.updatedAt, board.fetching);
  const onOpenAgent = useMemo(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined),
    [navigation],
  );

  return (
    <View style={{ flex: 1, backgroundColor: p.surface0 }}>
      <BoardHeader
        title="Keiyaku Kanshi"
        subtitle={[workspaceName, freshness].filter(Boolean).join(" · ")}
        p={p}
        fetching={board.fetching}
        onRefresh={board.refresh}
      />
      {board.data ? (
        <View style={{ maxWidth: 860, width: "100%", alignSelf: "center" }}>
          <SectionFilterBar board={board.data} active={filter} onSelect={setFilter} p={p} />
        </View>
      ) : null}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: layout.compact ? 14 : 24,
          paddingVertical: layout.compact ? 12 : 18,
          maxWidth: 860,
          width: "100%",
          alignSelf: "center",
        }}
      >
        {!cwd ? (
          <Text style={{ ...p.monoSmall, color: p.faint }}>no workspace directory</Text>
        ) : board.pending ? (
          <Text style={{ ...p.monoSmall, color: p.faint }}>loading board…</Text>
        ) : board.error ? (
          <Text selectable style={{ ...p.monoSmall, color: p.vermilion }}>
            ! {board.error}
          </Text>
        ) : board.data ? (
          <KanshiBoardView
            board={board.data}
            p={p}
            compact={layout.compact}
            filter={filter}
            onOpenAgent={onOpenAgent}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}
