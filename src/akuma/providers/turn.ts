import { AgentEventChannel, type Session, type TurnResult } from "../provider.js";

/** The native outcome, not proof that the attempt's resources retired. */
export function providerTurn(beforeEnd?: () => void) {
  const events = new AgentEventChannel();
  let resolve!: (result: TurnResult) => void;
  let reject!: (error: unknown) => void;
  const completion = new Promise<TurnResult>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  let terminal = false;
  const settle = (publish: () => void): boolean => {
    if (terminal) return false;
    terminal = true;
    try {
      beforeEnd?.();
      publish();
    } catch (error) {
      reject(error);
    } finally {
      events.end();
    }
    return true;
  };
  // Setup can fail before a Session is exposed to a consumer.
  void completion.catch(() => undefined);
  return {
    events,
    completion,
    session(fence: Session["admission"]["fence"]): Session {
      return { admission: { fence }, events, completion };
    },
    get terminal() {
      return terminal;
    },
    finish: (result: TurnResult) => settle(() => resolve(result)),
    fail: (error: unknown) => settle(() => reject(error)),
  };
}
