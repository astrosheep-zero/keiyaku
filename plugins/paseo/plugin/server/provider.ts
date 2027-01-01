import { realpath } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { negotiateProviderCapabilities, type ProviderConnection, type ProviderEvent, type ProviderPrompt, type ProviderRegistration, type ProviderStatus } from "@getpaseo/plugin/server/provider";
import type { AkumaTransport } from "./transport.js";
import { extractMessage, tellPresentation, type ExtractedMessage } from "./message.js";
import { createMirror } from "./mirror.js";
import { modelConfig, mirrorTarget } from "./model.js";
import type { StopAttempt } from "./stop.js";
import type { createRegistrationHandoff } from "./handoff.js";

type RegistrationHandoff = Pick<ReturnType<typeof createRegistrationHandoff>, "bind" | "providerClosed">;

export function createProvider(transport: AkumaTransport, handoff?: RegistrationHandoff,
  isReopening?: (agentId: string | undefined, world: string, akuId: string) => boolean,
  probe?: () => Promise<ProviderStatus>) {
  const sessions = new Set<{ agentId: string | undefined; world: string; akuId: string; observe(reannounce?: boolean): Promise<void>; stop(): Promise<void> }>();
  const matches = (session: { world: string; akuId: string }, { world, akuId }: { world: string; akuId: string }) =>
    session.world === world && session.akuId === akuId;
  async function select(input: { world: string; akuId: string }) {
    const target = { ...input, world: await realpath(input.world) };
    return [...sessions].filter((session) => matches(session, target));
  }
  const provider: ProviderRegistration = {
    id: "keiyaku", label: "Keiyaku", description: "Akuma runtime mirror", icon: "icon.svg",
    ...(probe === undefined ? {} : { status: probe }),
    async connect(request): Promise<ProviderConnection> {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      const capabilities = negotiateProviderCapabilities(request.capabilities, ["session.persistence", "prompt.message", "prompt.steer", "prompt.image", "session.can_stop_runtime"]);
      const listeners = new Set<(event: ProviderEvent) => void>();
      const local = new Map<string, { stop(): Promise<void>; stopExecution(requestId: string): Promise<void>; prompt(prompt: ProviderPrompt): Promise<void> }>();
      let closed = false;
      const emit = (event: ProviderEvent) => { if (!closed) for (const listener of listeners) listener(event); };
      return {
        version: 1, capabilities,
        onEvent(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        async send(input) {
          if (closed) throw new Error("Provider connection is closed");
          if (input.type === "catalog") {
            emit({ type: "catalog", requestId: input.requestId, catalog: {
              models: [], modes: [],
            } });
          } else if (input.type === "session.open") {
            if (local.has(input.sessionId)) throw new Error("Session already open");
            if (input.persistence && input.persistence.version !== 1) throw new Error("Unsupported persistence version");
            const target = await mirrorTarget(input.persistence?.data ?? input.config.providerOptions);
            const world = target.world;
            const mirror = createMirror(input.sessionId, emit, input.config.cwd);
            const cancellation = new AbortController();
            const agentId = input.config.env.PASEO_AGENT_ID;
            const skipRetained = input.history === "skip";
            const fresh = skipRetained && input.persistence === undefined;
            let publishOpening: (() => void) | undefined;
            let opening = true;
            let initialTurnSequence: number | undefined;
            let pending = false;
            let pendingReannounce = false;
            let running: Promise<void> | undefined;
            let observed: Readonly<{ cancel(): void; pulling: Promise<void> }> | undefined;
            const submissions = new Set<Promise<void>>();
            let stopping: Promise<StopAttempt> | undefined;
            function observeWindow(announce: boolean): Promise<void> {
              observed?.cancel();
              const controller = new AbortController();
              const signal = AbortSignal.any([controller.signal, cancellation.signal]);
              async function pump(ready: () => void) {
                try {
                  for await (const frame of transport.stream(world, target.akuId, signal)) {
                    if (signal.aborted) return;
                    if (opening && skipRetained && !publishOpening)
                      mirror.seed(frame, initialTurnSequence);
                    else mirror.publish(frame, announce, opening ? initialTurnSequence : undefined);
                    opening = false;
                    announce = false;
                    ready();
                  }
                } catch (error) {
                  if (!signal.aborted) {
                    const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown stream failure";
                    const line = stripVTControlCharacters(`Keiyaku mirror stream unavailable for ${target.akuId}: ${detail}`);
                    console.warn(line.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 400));
                  }
                } finally {
                  opening = false;
                  ready();
                  if (!signal.aborted) mirror.unreadable();
                }
              }
              return new Promise<void>((ready) => {
                observed = { cancel: () => controller.abort(), pulling: pump(ready) };
              });
            }
            // Every explicit refresh, Tell and Stop synchronization reopens the
            // one observation instead of reading beside it, so a late result can
            // never overwrite a newer snapshot, and hints coalesce into one.
            const mayObserve = () => !cancellation.signal.aborted && !(publishOpening && registration?.signal.aborted);
            function observe(reannounce = false): Promise<void> {
              if (!mayObserve()) return Promise.resolve();
              pending = true;
              pendingReannounce ||= reannounce;
              running ??= (async () => {
                while (pending && mayObserve()) {
                  pending = false;
                  const announce = pendingReannounce;
                  pendingReannounce = false;
                  await observeWindow(announce);
                }
              })().finally(() => { running = undefined; });
              return running;
            }
            const session = {
              agentId, world, akuId: target.akuId,
              observe,
              ...(fresh ? { async registered(signal: AbortSignal) {
                await observe();
                if (!signal.aborted && !cancellation.signal.aborted) {
                  publishOpening?.();
                  publishOpening = undefined;
                }
              } } : {}),
              async prompt(prompt: ProviderPrompt) {
                const respond = (result: Extract<ProviderEvent, { type: "session.prompt_result" }>["result"]) => emit({
                  type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: prompt.clientMessageId, result,
                });
                let message: ExtractedMessage;
                try {
                  cancellation.signal.throwIfAborted();
                  message = extractMessage(prompt);
                } catch (error) {
                  const failure = error instanceof Error ? error : new Error(String(error));
                  respond({ type: "failed", error: { message: failure.message } });
                  throw failure;
                }
                const steerTurnId = prompt.delivery === "steer" ? mirror.currentTurnId() : undefined;
                if (prompt.delivery === "steer" && steerTurnId === undefined) {
                  const failure = new Error("No observed Paseo Turn for steering; Tell was not submitted");
                  respond({ type: "failed", error: { message: failure.message } });
                  throw failure;
                }
                const release = mirror.hold();
                const submission = (async () => {
                  try {
                    const receipt = await transport.tell(world, target.akuId, cancellation.signal, message.text, message.images);
                    const admitted = tellPresentation(receipt, message.text, steerTurnId);
                    // Observe once while publication is held. An idle send may have
                    // started real work even when its receipt still says pending.
                    await session.observe();
                    mirror.admit(admitted.row, prompt.clientMessageId);
                    const observed = mirror.refreshedTurnId(admitted.row.tellId);
                    respond(admitted.result.type === "completed" && observed !== undefined
                      ? { type: "turn", turnId: observed } : admitted.result);
                  } catch (error) {
                    const failure = new Error(`${error instanceof Error ? error.message : String(error)}. Input may already be recorded; not retried.`);
                    respond({ type: "failed", error: { message: failure.message } });
                    await session.observe();
                    // Do not let the host treat an uncertain write as "unavailable"
                    // and replace execution before resubmitting the same input.
                    throw failure;
                  } finally {
                    release(!cancellation.signal.aborted);
                  }
                })();
                submissions.add(submission);
                try { await submission; } finally { submissions.delete(submission); }
              },
              async stop() {
                mirror.cancel("Observation closed; Akuma was not interrupted");
                cancellation.abort();
                const closing = observed;
                closing?.cancel();
                sessions.delete(session);
                local.delete(input.sessionId);
                await handoff?.providerClosed(agentId, session);
                await Promise.allSettled([...submissions]);
                await stopping;
                await running;
                await closing?.pulling;
                emit({ type: "session.closed", sessionId: input.sessionId });
              },
              stopExecution,
            };
            async function attemptStop(): Promise<StopAttempt> {
              if (cancellation.signal.aborted)
                return { kind: "uncertain", message: "Keiyaku could not prove the stop: the mirror closed before it was attempted" };
              const observed = mirror.observedTurn();
              let attempt: StopAttempt;
              try {
                attempt = await transport.stop(world, target.akuId, cancellation.signal);
              } catch (error) {
                attempt = { kind: "uncertain", message: `Keiyaku could not prove the stop: ${error instanceof Error ? error.message : String(error)}` };
              }
              await session.observe();
              if (attempt.kind === "stopped")
                observed?.cancel("Akuma execution was stopped from Paseo; the Akuma is preserved for a later Tell");
              return attempt;
            }
            async function stopExecution(requestId: string): Promise<void> {
              if (isReopening?.(agentId, world, target.akuId)) {
                emit({ type: "request.failed", requestId,
                  error: { message: "Keiyaku mirror reopen is in flight or unconfirmed. Akuma was not stopped." } });
                return;
              }
              stopping ??= attemptStop().finally(() => { stopping = undefined; });
              const attempt = await stopping;
              if (attempt.kind === "stopped" || attempt.kind === "closed-locally") emit({ type: "request.completed", requestId });
              else emit({ type: "request.failed", requestId, error: { message: attempt.message } });
            }
            const registration = handoff?.bind(agentId, session);
            if (fresh && registration) {
              publishOpening = mirror.holdOpening(registration.signal);
              registration.signal.addEventListener("abort", () => {
                if (publishOpening) observed?.cancel();
              }, { once: true });
            }
            sessions.add(session);
            local.set(input.sessionId, session);
            emit({ type: "session.opened", requestId: input.requestId, sessionId: input.sessionId,
              capabilities, restoration: "core", cwd: input.config.cwd,
              persistence: { version: 1, data: { world, akuId: target.akuId } } });
            {
              try {
                const observed = await transport.status(world, target.akuId, cancellation.signal);
                initialTurnSequence = observed.activeTurnSequence;
                if (observed.cwd) mirror.setCwd(observed.cwd);
                if (!cancellation.signal.aborted) emit({ type: "session.config", sessionId: input.sessionId, config: modelConfig(observed) });
              } catch (error) {
                if (!cancellation.signal.aborted) emit({ type: "session.notice", sessionId: input.sessionId, notice: {
                  id: "keiyaku:model", severity: "warning", title: "Akuma model unavailable",
                  description: error instanceof Error ? error.message : String(error),
                } });
              }
            }
            // Ready names the first observed window, or the explicit report that
            // none could be read. It never waits for the observation to end.
            await session.observe();
            if (!cancellation.signal.aborted) {
              registration?.ready();
              emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
            }
          } else if (input.type === "session.can_stop_runtime") {
            emit({ type: "session.can_stop_runtime", requestId: input.requestId, sessionId: input.sessionId,
              canStop: !local.has(input.sessionId) });
          } else if (input.type === "session.interrupt" || input.type === "session.close") {
            const session = local.get(input.sessionId);
            if (input.type === "session.close") {
              await session?.stop();
              emit({ type: "request.completed", requestId: input.requestId });
            } else if (session === undefined) {
              emit({ type: "request.failed", requestId: input.requestId,
                error: { message: "Keiyaku mirror session is not open" } });
            } else await session.stopExecution(input.requestId);
          } else if (input.type === "session.prompt") {
            const session = local.get(input.sessionId);
            if (session) await session.prompt(input.prompt);
            else emit({ type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId,
              result: { type: "failed", error: { message: "Keiyaku mirror session is not open" } } });
          } else if ("requestId" in input) {
            emit({ type: "request.failed", requestId: input.requestId, error: { message: "Unsupported Keiyaku mirror operation" } });
          }
        },
        async close() {
          await Promise.all([...local.values()].map((session) => session.stop()));
          closed = true;
          listeners.clear();
        },
      };
    },
  };
  return {
    provider,
    hasSession(id: string, world: string, akuId: string) {
      return [...sessions].some((session) => session.agentId === id || matches(session, { world, akuId }));
    },
    async refresh(input: { world: string; akuId: string }) {
      const selected = await select(input);
      for (const session of selected) void session.observe();
      return { woken: selected.length };
    },
    async sync(input: { world: string; akuId: string }) {
      await Promise.all((await select(input)).map((session) => session.observe(true)));
    },
    async close() { await Promise.all([...sessions].map((session) => session.stop())); },
  };
}
