import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import { matchesCanonicalMirror } from "./mirror-identity.js";
import { StaleDirectory, type DirectoryIndex } from "./directory.js";
import { raceAbort, type StatusReader } from "./transport.js";

type Target = { world: string; akuId: string; unarchive?: boolean | undefined };
type RefreshLocal = (input: { world: string; akuId: string }) => Promise<{ woken: number }>;
const active = (status: PaseoAgent["status"]) => status === "running" || status === "initializing";

/** Recovery and attachment share the activation's current-connection directory. */
export function createReopener(directory: DirectoryIndex, service?: PaseoApi) {
  type Reload = ReturnType<PaseoAgentHandle["reload"]>;
  type Identity = { world: string; akuId: string };
  type Reopening = Identity & ({ kind: "pending"; signal: AbortSignal; result: Reload } | { kind: "unconfirmed" });
  const reopens = new Map<string, Reopening>();
  function hasReopen(agentId: string | undefined, world: string, akuId: string, unconfirmedOnly = false): boolean {
    for (const [id, entry] of reopens) {
      if (unconfirmedOnly && entry.kind !== "unconfirmed") continue;
      if (id === agentId || (entry.world === world && entry.akuId === akuId)) return true;
    }
    return false;
  }
  async function refreshOrReopen(paseo: PaseoApi, input: Target, refreshLocal: RefreshLocal, { permissions, recovery }: {
    permissions?: readonly string[] | undefined;
    recovery?: { id: string; status: StatusReader; signal: AbortSignal };
  } = {}): Promise<{ woken: number }> {
    const allowArchived = !recovery && input.unarchive === true;
    const canReload = (status: PaseoAgent["status"] | undefined) =>
      status !== undefined && (recovery ? status === "closed" : !active(status));
    const timeout = AbortSignal.timeout(4000);
    const signal = recovery ? AbortSignal.any([timeout, recovery.signal]) : timeout;
    try {
      return await raceAbort(signal, async () => {
        const world = await realpath(input.world);
        signal.throwIfAborted();
        const local = await refreshLocal({ world, akuId: input.akuId });
        if (local.woken > 0) return local;
        if (hasReopen(undefined, world, input.akuId, true)) return local;
        if (service && paseo !== service && permissions && !permissions.includes("workspace.write")) return local;
        for (let attempt = 0; ; attempt++) {
          let joinedReload = false;
          try {
            const evidence = await directory.read(paseo, signal);
            // Archived mappings still count towards ambiguity.
            const candidates = await evidence.mirrors(world, input.akuId);
            if (candidates.length !== 1) return { woken: 0 };
            const candidate = candidates[0]!;
            if (candidate.archivedAt && !allowArchived) return { woken: 0 };
            if (recovery) {
              if (candidate.id !== recovery.id || !canReload(candidate.status)) return { woken: 0 };
              const work = await recovery.status(world, input.akuId, signal);
              if (work.activeTurnSequence === undefined) return { woken: 0 };
              evidence.assertCurrent();
            }
            const agent = await evidence.refresh(candidate.id, "mirror");
            // Paseo reload interrupts an active session and unarchives its agent.
            if (!canReload(agent.status) || (agent.archivedAt && !allowArchived)) return { woken: 0 };
            if (!(await matchesCanonicalMirror(agent, world, input.akuId, allowArchived)))
              return evidence.changed(`mirror ${candidate.id} changed identity or archive state`);
            const beforeReload = await refreshLocal({ world, akuId: input.akuId });
            if (beforeReload.woken > 0) return beforeReload;
            if (hasReopen(candidate.id, world, input.akuId, true)) return { woken: 0 };
            let reopening = reopens.get(candidate.id);
            if (!reopening) {
              const identity = { world, akuId: input.akuId };
              const reloadHost = service ?? paseo;
              const result = Promise.resolve().then(async () => {
                if (!canReload(evidence.current(candidate.id)?.status)) return null;
                // Caller visibility was checked above. Caller disposal must not
                // retire the activation's interrupt guard.
                const handle = reloadHost.agents.ref(agent);
                try {
                  return await handle.reload();
                } catch (error) {
                  if (!(error instanceof Error && error.name === "DaemonRpcError"))
                    reopens.set(candidate.id, { kind: "unconfirmed", ...identity });
                  throw error;
                }
              }).finally(() => {
                if (reopens.get(candidate.id)?.kind === "pending") reopens.delete(candidate.id);
              });
              void result.catch(() => {});
              reopening = { kind: "pending", ...identity, signal: evidence.signal, result };
              reopens.set(candidate.id, reopening);
            }
            if (reopening.kind !== "pending" || reopening.signal !== evidence.signal ||
                reopening.world !== world || reopening.akuId !== input.akuId) return { woken: 0 };
            joinedReload = true;
            let reloaded;
            try {
              reloaded = await reopening.result;
            } catch (error) {
              signal.throwIfAborted();
              const opened = await refreshLocal({ world, akuId: input.akuId });
              if (opened.woken) return opened;
              throw error;
            }
            // Unarchiving can change the watched revision itself.
            const assertReloadCurrent = candidate.archivedAt ? () => evidence.signal.throwIfAborted() : evidence.assertCurrent;
            assertReloadCurrent();
            const matched = reloaded?.agent.id === candidate.id && reloaded.agent.status !== "closed" &&
              await matchesCanonicalMirror(reloaded.agent, world, input.akuId);
            assertReloadCurrent();
            return { woken: matched ? 1 : 0 };
          } catch (error) {
            if (recovery || joinedReload || !(error instanceof StaleDirectory) || attempt === 1) throw error;
          }
        }
      });
    } catch (error) {
      if (!recovery?.signal.aborted)
        console.warn(`Keiyaku mirror refresh skipped: ${error instanceof Error ? error.message : String(error)}`);
      return { woken: 0 };
    }
  }

  async function recover(paseo: PaseoApi, status: StatusReader, refreshLocal: RefreshLocal, signal: AbortSignal,
    hasSession: (id: string, world: string, akuId: string) => boolean) {
    const evidence = await directory.read(paseo, signal);
    const pass = AbortSignal.any([signal, evidence.signal]);
    const targets = evidence.recoveryMirrors().filter(target => target.status === "closed" || active(target.status));
    const worlds = new Map<string, string | undefined>();
    for (const { world } of targets) {
      if (pass.aborted) return;
      if (!isAbsolute(world) || worlds.has(world)) continue;
      worlds.set(world, await raceAbort(pass, () => realpath(world)).catch(() => undefined));
    }
    if (pass.aborted) return;
    type Mirror = { id: string; world: string; akuId: string };
    // Only agents from this initial snapshot can enter the pass. Old provider
    // sessions can finish closing after publication of the replacement.
    const ready = new ReadableStream<Mirror>({
      start(queue) {
        const retiring = new Map<string, Mirror>();
        // No awaits between reading live status and installing the listener.
        for (const { id, world: raw, akuId } of targets) {
          const world = worlds.get(raw);
          const value = evidence.current(id);
          if (!world || value?.mirror?.akuId !== akuId || value.archivedAt || hasSession(id, world, akuId)) continue;
          if (value.status === "closed") queue.enqueue({ id, world, akuId });
          else if (active(value.status)) retiring.set(id, { id, world, akuId });
        }
        if (!retiring.size || pass.aborted) return queue.close();
        const unsubscribe = evidence.onMirrorChange((id, value) => {
          const target = retiring.get(id);
          if (!target) return;
          // Reopening adjudicates the latest World against the canonical target.
          if (value?.mirror?.akuId === target.akuId && !value.archivedAt) {
            if (value.status !== "closed") return;
            queue.enqueue(target);
          }
          retiring.delete(id);
          if (!retiring.size) finish();
        });
        const timer = setTimeout(finish, 5000);
        pass.addEventListener("abort", finish, { once: true });
        function finish() {
          unsubscribe();
          clearTimeout(timer);
          pass.removeEventListener("abort", finish);
          queue.close();
        }
      },
    }).getReader();
    async function worker() {
      while (!pass.aborted) {
        const { done, value: target } = await ready.read();
        if (done || pass.aborted) return;
        await refreshOrReopen(paseo, target, refreshLocal, { recovery: { id: target.id, status, signal: pass } });
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
  }
  return { refreshOrReopen, recover, isReopening: hasReopen };
}
