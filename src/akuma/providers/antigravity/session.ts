import type * as Acp from "@agentclientprotocol/sdk";
import {
  AgentEventChannel,
  launchPrompt,
  modelEvent,
  type AttemptCustody,
  type PermissionRequest,
  type Session,
  type TellSubmission,
  type TurnResult,
} from "../../provider.js";
import { createAcpEventState, flushAcpEvents, type AcpEventState } from "../acp/events.js";
import { acpDiagnostic } from "../acp/transport.js";
import { nonblank, object } from "../decode.js";
import { providerTurn } from "../turn.js";
import { answerResult, emitAntigravityUpdate } from "./events.js";
import { connect, openSession, type Launch, type PermissionHandler, type StartInput } from "./native.js";

type Connection = Awaited<ReturnType<typeof connect>>;
type Handoff = {
  prevSeq: number;
  nextSeq: number;
  tellId: string;
  resolve(value: TellSubmission): void;
};
const ended = { kind: "turn-ended" } as const;

function promptDriver(
  native: Connection,
  sessionId: string,
  turn: ReturnType<typeof providerTurn>,
  narration: AcpEventState,
  finish: (outcome: TurnResult) => void,
) {
  const { agent, acp, signal } = native;
  let activeSeq = 0;
  let inFlight = 0;
  let handoff: Handoff | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let latest: Acp.StopReason | undefined;
  let failure: string | undefined;

  const end = () => {
    handoff?.resolve(ended);
    handoff = undefined;
  };
  const settle = (seq: number, outcome: Acp.PromptResponse | { error: unknown }) => {
    inFlight--;
    if (turn.terminal || signal.aborted) return;
    if ("error" in outcome && handoff?.nextSeq === seq && outcome.error instanceof acp.RequestError) {
      // A gated session refused just the new prompt. Its predecessor still owns the Turn.
      activeSeq = handoff.prevSeq;
      end();
      return;
    }
    if ("error" in outcome) failure ??= acpDiagnostic(acp, outcome.error);
    else if (!["end_turn", "max_tokens", "max_turn_requests"].includes(outcome.stopReason))
      failure ??= `Antigravity prompt ended ${outcome.stopReason}`;
    else if (seq === activeSeq) latest = outcome.stopReason;

    if (handoff) {
      handoff.resolve(failure === undefined ? { kind: "accepted", fence: `${sessionId}:${handoff.tellId}` } : ended);
      handoff = undefined;
    }
    if (inFlight === 0)
      finish(
        failure === undefined
          ? answerResult(narration, latest === "end_turn")
          : { kind: "failed", diagnostic: failure },
      );
  };
  const send = (seq: number, text: string) => {
    inFlight++;
    void agent
      .request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text }],
      })
      .then(
        (response) => settle(seq, response),
        (error: unknown) => settle(seq, { error }),
      );
  };
  const tell: NonNullable<Session["tell"]> = ({ id, text }) => {
    const submission = queue.then(() => {
      // If the successor finished first, only a stale predecessor remains on the wire.
      if (turn.terminal || signal.aborted || failure !== undefined || latest !== undefined) return ended;
      return new Promise<TellSubmission>((resolve) => {
        const prevSeq = activeSeq;
        handoff = { prevSeq, nextSeq: ++activeSeq, tellId: id, resolve };
        send(activeSeq, text);
      });
    });
    queue = submission;
    return submission;
  };
  signal.addEventListener("abort", end, { once: true });
  return { start: (text: string) => send(0, text), tell, end };
}

function permissionHandler(events: AgentEventChannel, interactive: boolean, retired: AbortSignal): PermissionHandler {
  const pending = new Map<string, PermissionRequest>();
  const publish = () => events.emit({ type: "permission", requests: [...pending.values()] });
  return ({ params, requestId, signal }) => {
    const call = params.toolCall;
    const tool = nonblank(call.name) ?? nonblank(call.title);
    if (tool === "ask_question" || !interactive) {
      const reject = params.options.find((option) => option.kind === "reject_once");
      return { outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } };
    }
    const until = AbortSignal.any([signal, retired]);
    if (until.aborted) return { outcome: { outcome: "cancelled" } };
    const id = String(requestId);
    const input = object(call.rawInput) ?? object(call.args);
    const resources = new Set((call.locations ?? []).map(({ path }) => path));
    const resource = nonblank(input?.Path) ?? nonblank(input?.CommandLine);
    if (resource) resources.add(resource);
    pending.set(id, {
      id,
      action: call.kind ?? tool ?? call.toolCallId,
      resources: [...resources],
      ...(tool === undefined ? {} : { tool }),
    });
    publish();
    return new Promise<Acp.RequestPermissionResponse>((resolve) => {
      until.addEventListener(
        "abort",
        () => {
          pending.delete(id);
          publish();
          resolve({ outcome: { outcome: "cancelled" } });
        },
        { once: true },
      );
    });
  };
}

export async function startSession(launch: Launch, input: StartInput, custody: AttemptCustody): Promise<Session> {
  const events = new AgentEventChannel();
  const emit = events.emit.bind(events);
  const narration = createAcpEventState(emit);
  const retired = new AbortController();
  let prompts: ReturnType<typeof promptDriver> | undefined;
  const turn = providerTurn(events, () => {
    prompts?.end();
    retired.abort();
    flushAcpEvents(narration, emit);
  });
  const finish = (result: TurnResult) => {
    if (turn.finish(result)) void native.close();
  };
  const native = await connect(launch, input, custody, {
    get terminal() {
      return turn.terminal;
    },
    stop: (diagnostic) => turn.finish({ kind: "failed", diagnostic }),
    permission: permissionHandler(events, launch.config.dangerouslySkipPermissions === false, retired.signal),
    update(update) {
      if (turn.terminal || !prompts) return;
      try {
        emitAntigravityUpdate(update, narration, emit);
      } catch (error) {
        if (turn.fail(error)) void native.close();
      }
    },
  });
  try {
    const { sessionId, model } = await openSession(native, input, launch.config);
    custody.signal.throwIfAborted();
    emit({ type: "session", coordinate: { sessionId } });
    if (model !== undefined) emit(modelEvent(model));
    prompts = promptDriver(native, sessionId, turn, narration, finish);
    prompts.start(launchPrompt(input.launchTells));
    void native.exited.then((exit) =>
      finish({
        kind: "failed",
        diagnostic: exit.stderr || `Antigravity process exited (${exit.code ?? exit.signal})`,
      }),
    );
    return { admission: { fence: sessionId }, events, completion: turn.completion, tell: prompts.tell };
  } catch (error) {
    if (turn.fail(error) && !custody.signal.aborted) void native.close();
    throw error;
  }
}
