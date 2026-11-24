import { KeiyakuError } from "../errors.js";
import { durationSchema, validateAkumaInput, validateTellObservation } from "./call-input.js";
import type { WorldRoot } from "../world.js";
import {
  emitPluginSignal,
  outcomePluginObserver,
  stderrPluginDiagnostic,
  withAkumaWaitDeferrals,
} from "../plugin/akuma-signals.js";
import type { AkumaStreamSnapshot } from "./akuma-stream.js";
import { AkumaOwner } from "./akuma-owner.js";
import { executeAskAkuma, executeTellAkuma } from "./akuma-selection-execution.js";
import { type AkumaStatus } from "./akuma.js";
import { type KillEvidence } from "./heart/index.js";
import { captureAkumaHost, type AkumaHostOptions } from "../body-host.js";
export type { AkumaHostOptions } from "../body-host.js";
import type { BodyLauncher } from "./body-launch.js";
import { parseAkumaId, type AkumaId } from "./identity.js";
import type { ActivityHistory } from "./projection.js";
import { canonicalDocument, type JsonSchemaDocument } from "./schema.js";
import { type AkumaAskResult, type AkumaTellResult } from "./selection-observation.js";

import type { AkumaWaitItem } from "./selection-observation.js";

export type AkumaWaitOptions = Readonly<{ timeoutMs?: number; signal?: AbortSignal }>;
export type AkumaWaitOutcome = Readonly<{
  reason: "completed" | "deadline";
  status: Exclude<AkumaWaitItem, { state: "missing" | "unavailable" }>;
}>;
export type AkumaHistoryOptions = Readonly<{ before?: number; since?: number; limit?: number }>;
export type AkumaSignalOptions = Readonly<{ signal?: AbortSignal }>;

/** Capture the observer capability, not the caller's mutable options object. */
export function captureAkumaHostDiagnostic(host: AkumaHostOptions | undefined): AkumaHostOptions["reportDiagnostic"] {
  return captureAkumaHost(host).reportDiagnostic;
}

export type AkumaReportOptions = AkumaSignalOptions;
export type AkumaReportResult =
  | Readonly<{ kind: "recorded"; reportId: string }>
  | Readonly<{ kind: "refused"; reason: "not-born" | "not-executing" }>;

export type AkumaTellOptions = AkumaSignalOptions &
  Readonly<{ interrupt?: boolean; initiator?: string; wait?: boolean; timeoutMs?: number }>;
export type AkumaAskOptions = Omit<AkumaTellOptions, "wait"> & Readonly<{ schema: JsonSchemaDocument }>;

export type { AkumaAskResult, AkumaTellResult, KillEvidence };

function signalOption(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof AbortSignal)) throw new KeiyakuError("invalid-input", "signal must be an AbortSignal");
  return value;
}

class AkumaHandle {
  constructor(
    readonly id: AkumaId,
    private readonly root: WorldRoot,
    private readonly reportDiagnostic: (message: string) => void,
    private readonly spawn: BodyLauncher,
  ) {
    Object.freeze(this);
  }

  private owner(observing = false): AkumaOwner {
    return new AkumaOwner(
      this.id,
      this.root,
      observing ? outcomePluginObserver({ world: this.root, reportDiagnostic: this.reportDiagnostic }) : undefined,
    );
  }

  async tell(prompt: string, options: AkumaTellOptions = {}): Promise<AkumaTellResult> {
    if (typeof prompt !== "string") throw new KeiyakuError("invalid-input", "Akuma tell prompt must be a string");
    if (typeof options !== "object" || options === null || Array.isArray(options))
      throw new KeiyakuError("invalid-input", "Akuma tell options must be an object");
    if ("schema" in options) throw new KeiyakuError("invalid-input", "Akuma tell does not accept schema; use ask");
    const unknown = Object.keys(options).find(
      (key) => !["interrupt", "initiator", "signal", "timeoutMs", "wait"].includes(key),
    );
    if (unknown !== undefined)
      throw new KeiyakuError("invalid-input", `Akuma tell options has unknown field: ${unknown}`);
    validateTellObservation(options);
    const signal = signalOption(options.signal);
    signal?.throwIfAborted();
    const input = {
      ...options,
      spawn: this.spawn,
      path: this.root,
      id: this.id,
      body: prompt,
      outcomeObserved: outcomePluginObserver({ world: this.root, reportDiagnostic: this.reportDiagnostic }),
    };
    return options.wait === true
      ? await withAkumaWaitDeferrals(
          { world: this.root, reportDiagnostic: this.reportDiagnostic },
          { akumaIds: [this.id] },
          signal,
          async () => await executeTellAkuma(input),
        )
      : await executeTellAkuma(input);
  }

  async ask(prompt: string, options: AkumaAskOptions): Promise<AkumaAskResult> {
    if (typeof prompt !== "string") throw new KeiyakuError("invalid-input", "Akuma ask prompt must be a string");
    if (typeof options !== "object" || options === null || Array.isArray(options))
      throw new KeiyakuError("invalid-input", "Akuma ask options must be an object");
    const unknown = Object.keys(options).find(
      (key) => !["schema", "timeoutMs", "interrupt", "initiator", "signal"].includes(key),
    );
    if (unknown !== undefined)
      throw new KeiyakuError("invalid-input", `Akuma ask options has unknown field: ${unknown}`);
    validateAkumaInput(durationSchema.optional(), options.timeoutMs);
    const signal = signalOption(options.signal);
    signal?.throwIfAborted();
    const schema = canonicalDocument(options.schema);
    return await withAkumaWaitDeferrals(
      { world: this.root, reportDiagnostic: this.reportDiagnostic },
      { akumaIds: [this.id] },
      signal,
      async () => {
        return await executeAskAkuma({
          spawn: this.spawn,
          path: this.root,
          id: this.id,
          outcomeObserved: outcomePluginObserver({ world: this.root, reportDiagnostic: this.reportDiagnostic }),
          body: prompt,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          schemaJson: schema.jsonText,
          ...(options.interrupt === true ? { interrupt: true } : {}),
          ...(options.initiator === undefined ? {} : { initiator: options.initiator }),
          ...(signal === undefined ? {} : { signal }),
        });
      },
    );
  }

  async report(text: string, options: AkumaReportOptions = {}): Promise<AkumaReportResult> {
    if (typeof text !== "string" || text.trim() === "")
      throw new KeiyakuError("invalid-input", "Akuma report text must be nonblank");
    if (typeof options !== "object" || options === null || Array.isArray(options))
      throw new KeiyakuError("invalid-input", "Akuma report options must be an object");
    const unknown = Object.keys(options).find((key) => !["signal"].includes(key));
    if (unknown !== undefined)
      throw new KeiyakuError("invalid-input", `Akuma report options has unknown field: ${unknown}`);
    const signal = signalOption(options.signal);
    const result = await this.owner().report({ text, at: new Date().toISOString() }, signal);
    if (result.kind !== "recorded") return result;
    const { report, audience } = result;
    if (audience.kind === "unavailable") {
      try {
        void Promise.resolve(
          this.reportDiagnostic(`Akuma ${this.id} report audience unavailable: ${audience.diagnostic}`),
        ).catch(() => {});
      } catch {
        // Optional diagnostics cannot change an admitted report.
      }
    }
    await emitPluginSignal(
      { world: this.root, reportDiagnostic: this.reportDiagnostic },
      {
        kind: "akuma.reported",
        akumaId: this.id,
        bodySequence: report.bodySequence,
        turnSequence: report.turnSequence,
        reportSequence: report.sequence,
        text: report.text,
        at: report.at,
        ...(audience.kind === "known" ? { audience: audience.owners } : {}),
      },
    );
    return { kind: "recorded", reportId: `report/${report.sequence}` };
  }

  async status(): Promise<AkumaStatus> {
    return await this.owner(true).status();
  }

  async wait(options: AkumaWaitOptions = {}): Promise<AkumaWaitOutcome> {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new KeiyakuError("invalid-input", "Akuma wait options must be an object");
    }
    const unknown = Object.keys(options).find((key) => key !== "timeoutMs" && key !== "signal");
    if (unknown !== undefined)
      throw new KeiyakuError("invalid-input", `Akuma wait options has unknown field: ${unknown}`);
    validateAkumaInput(durationSchema.optional(), options.timeoutMs);
    const signal = signalOption(options.signal);
    return await withAkumaWaitDeferrals(
      { world: this.root, reportDiagnostic: this.reportDiagnostic },
      { akumaIds: [this.id] },
      signal,
      async () => {
        return await this.owner(true).waitReceipt({
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(signal === undefined ? {} : { signal }),
        });
      },
    );
  }

  async history(options: AkumaHistoryOptions = {}): Promise<ActivityHistory> {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new KeiyakuError("invalid-input", "Akuma history options must be an object");
    }
    const unknown = Object.keys(options).find((key) => !["before", "since", "limit"].includes(key));
    if (unknown !== undefined)
      throw new KeiyakuError("invalid-input", `Akuma history options has unknown field: ${unknown}`);
    return (await this.owner(true).history({
      ...(options.before === undefined ? {} : { before: options.before }),
      ...(options.since === undefined ? {} : { since: options.since }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    })) as ActivityHistory;
  }

  stream(options: AkumaSignalOptions = {}): AsyncIterable<AkumaStreamSnapshot> {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new KeiyakuError("invalid-input", "Akuma stream options must be an object");
    }
    const unknown = Object.keys(options).find((key) => key !== "signal");
    if (unknown !== undefined)
      throw new KeiyakuError("invalid-input", `Akuma stream options has unknown field: ${unknown}`);
    const signal = signalOption(options.signal);
    return this.owner(true).stream(signal === undefined ? {} : { signal });
  }

  async kill(options: Readonly<{ signal?: AbortSignal; initiator?: string }> = {}): Promise<KillEvidence> {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new KeiyakuError("invalid-input", "Akuma kill options must be an object");
    }
    if (options.initiator !== undefined && (typeof options.initiator !== "string" || options.initiator.trim() === ""))
      throw new KeiyakuError("invalid-input", "Akuma kill initiator must be a nonblank string");
    const signal = signalOption(options.signal);
    signal?.throwIfAborted();
    return await this.owner().kill({
      ...(signal === undefined ? {} : { signal }),
      ...(options.initiator === undefined ? {} : { initiator: options.initiator }),
    });
  }
}

const AKUMA_HANDLE = Symbol("Akuma handle");

export class Akuma extends AkumaHandle {
  private constructor(
    token: typeof AKUMA_HANDLE,
    id: AkumaId,
    root: WorldRoot,
    reportDiagnostic: (message: string) => void,
    spawn: BodyLauncher,
  ) {
    if (token !== AKUMA_HANDLE) throw new TypeError("Akuma handles are created by Akumas.of");
    super(id, root, reportDiagnostic, spawn);
  }
}

/** Internal product composition; hosting is captured independently of public operation inputs. */
export function akumaWithLauncher(
  root: WorldRoot,
  selector: string,
  spawn: BodyLauncher,
  host?: AkumaHostOptions,
): Akuma {
  if (typeof root !== "string") throw new KeiyakuError("invalid-input", "Akumas.of world must be a WorldRoot");
  const reportDiagnostic = captureAkumaHostDiagnostic(host) ?? stderrPluginDiagnostic;
  return Reflect.construct(Akuma, [AKUMA_HANDLE, parseAkumaId(selector).id, root, reportDiagnostic, spawn]) as Akuma;
}
