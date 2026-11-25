type TurnHistoryId = `turn/${number}`;
import type { PauseFact, TellFact } from "./heart/index.js";
import type { AkumaId } from "./identity.js";

export type CallInitialTell = Readonly<{
  tellId: string;
  body: string;
  initiator?: string;
}>;

export type InitialTellAdmissionInput = Readonly<{
  id: AkumaId;
  initialTell: CallInitialTell;
  signal?: AbortSignal;
}>;

type TellAction = Readonly<{ kind: "started" | "steering"; historyId: TurnHistoryId }>;
export type TellWake =
  | TellAction
  | Readonly<{ kind: "confirmation-stopped"; reason: "deadline" | "hung" | "untidy" | "stopped"; diagnostic: string }>
  | Readonly<{ kind: "pending" }>
  | Readonly<{ kind: "failed"; diagnostic: string; reason?: "undelivered"; logPath?: string }>;

/** The progress receipt carries only the Tell coordinates progress needs; Heart keeps the native row. */
export type TellResult = Readonly<{
  admission: Readonly<{ tellId: string }>;
  row: Readonly<{ sequence: number; at: string; text: string }>;
  wake: TellWake;
  interruption?:
    | Readonly<{ kind: "completed"; bodySequence: number }>
    | Readonly<{ kind: "pending"; bodySequence: number }>
    | Readonly<{ kind: "unavailable"; bodySequence: number; evidence: "hung" | "untidy" }>;
}>;
export type TellSettlement = TellResult & Readonly<{ action?: TellAction }>;

/** Freeze known admission before waiting for wake; no later read can replace it. */
export function pendingTellReceipt(tell: TellFact, barrier?: PauseFact): TellResult {
  return {
    admission: { tellId: tell.id },
    row: { sequence: tell.sequence, at: tell.recordedAt, text: tell.body },
    wake: { kind: "pending" },
    ...(barrier === undefined ? {} : { interruption: { kind: "pending", bodySequence: barrier.bodySequence } }),
  };
}

export type CallInitialTellAdmission =
  | Readonly<{ kind: "admitted"; tell: TellFact; wake: Promise<TellResult> }>
  | Readonly<{ kind: "not-born" }>;
