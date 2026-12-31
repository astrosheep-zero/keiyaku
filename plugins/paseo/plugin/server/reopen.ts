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
  const inFlight = new Map<string, Identity & { signal: AbortSignal; result: Reload }>();
  const uncertain = new Map<string, Identity>();
  function matches(entries: ReadonlyMap<string, Identity>, agentId: string | undefined, world: string, akuId: string) {
    if (agentId && entries.has(agentId)) return true;
    for (const entry of entries.values()) if (entry.world === world && entry.akuId === akuId) return true;
    return false;
  }
  function isReopening(agentId: string | undefined, world: string, akuId: string): boolean {
    return matches(inFlight, agentId, world, akuId) || matches(uncertain, agentId, world, akuId);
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
        if (matches(uncertain, undefined, world, input.akuId)) return local;
        if (service && paseo !== service && permissions && !permissions.includes("workspace.write")) return local;
        for (let attempt = 0; ; attempt++) {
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
            const current = await raceAbort(signal, () => paseo.agents.ref(candidate.id).refresh());
            evidence.assertCurrent();
            if (!current) return evidence.changed(`mirror ${candidate.id} disappeared`);
            // Paseo reload interrupts an active session and unarchives its agent.
            const { status, archivedAt } = current.agent;
            if (!canReload(status) || (archivedAt && !allowArchived)) return { woken: 0 };
            if (current.agent.id !== candidate.id || !(await matchesCanonicalMirror(current.agent, world, input.akuId, allowArchived)))
              return evidence.changed(`mirror ${candidate.id} changed identity or archive state`);
            const beforeReload = await refreshLocal({ world, akuId: input.akuId });
            if (beforeReload.woken > 0) return beforeReload;
            let reopening = inFlight.get(candidate.id);
            if (!reopening) {
              if (matches(uncertain, candidate.id, world, input.akuId)) return { woken: 0 };
              // Caller visibility was checked above. The activation must own
              // reload so caller disposal cannot retire the interrupt guard.
              const reloadHost = service ?? paseo;
              const result = Promise.resolve().then(async () => {
                if (!canReload(evidence.current(candidate.id)?.status)) return null;
                const handle = reloadHost.agents.ref(current.agent);
                try {
                  return await handle.reload();
                } catch (error) {
                  // Only a host RPC error proves rejection. A lost reply
                  // cannot rule out a late host interrupt in this activation.
                  if (!(error instanceof Error && error.name === "DaemonRpcError"))
                    uncertain.set(candidate.id, { world, akuId: input.akuId });
                  throw error;
                }
              }).finally(() => inFlight.delete(candidate.id));
              void result.catch(() => {});
              reopening = { world, akuId: input.akuId, signal: evidence.signal, result };
              inFlight.set(candidate.id, reopening);
            } else if (reopening.signal !== evidence.signal || reopening.world !== world || reopening.akuId !== input.akuId) {
              return { woken: 0 };
            }
            let reloaded;
            try {
              reloaded = await reopening.result;
            } catch (error) {
              signal.throwIfAborted();
              const opened = await refreshLocal({ world, akuId: input.akuId });
              if (opened.woken) return opened;
              throw error;
            }
            // Unarchiving updates the directory entry's archivedAt revision itself, so check
            // full revision stability only when the mirror started unarchived.
            if (!candidate.archivedAt) evidence.assertCurrent();
            else if (evidence.signal.aborted) throw new StaleDirectory();
            const matched = reloaded?.agent.id === candidate.id &&
              reloaded.agent.status !== "closed" &&
              await matchesCanonicalMirror(reloaded.agent, world, input.akuId, false);
            if (!candidate.archivedAt) evidence.assertCurrent();
            else if (evidence.signal.aborted) throw new StaleDirectory();
            return { woken: matched ? 1 : 0 };
          } catch (error) {
            if (recovery || !(error instanceof StaleDirectory) || attempt === 1) throw error;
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
  return { refreshOrReopen, recover, isReopening };
}
