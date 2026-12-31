import { akumaNameError, loadPreparedArchetype } from "./archetype.js";
import type { ExecutionAttribution } from "../attribution/index.js";
import { decodeAkumaCaller, type AkumaCaller } from "./caller.js";
import { Settings } from "../settings.js";
import type { WorldRoot } from "../world.js";
import { AkumaOwner } from "./akuma-owner.js";
import type { BodyLauncher } from "./body-launch.js";
import { tellWakeRuntime, type TellResult } from "./body.js";
import type { CallInitialTell } from "./call-initial-tell.js";
import { bareOption, canonicalBirthCwd } from "./call-input.js";
import { validateAkumaName } from "../identity/normalize.js";
import { type AllocatedAkuma } from "./identity.js";
import { PreparedCallAdmissionError, prepareCall, publishPreparedCall, type PreparedCall } from "./publication.js";

type AkumaCallContext = Readonly<{ cwdCanonical?: true }>;

export type AkumaConfiguration = Readonly<{ home?: string; settings?: Settings }>;

export type InitialCallTell = CallInitialTell;

/** One admitted call: the leading child identity plus the exact live initial Tell evidence when supplied. */
export type AdmittedAkumaCall = Readonly<{
  id: AllocatedAkuma["id"];
  cwd: string;
  tell?: TellResult;
  /** The native failure after a confirmed birth. */
  failure?: unknown;
  failureStage?: "birth" | "tell" | "wake";
}>;

type AkumaCallLaunchInput = Readonly<{
  akumaName: string;
  cwd?: string;
  bare?: boolean;
  initiator?: string;
  caller?: AkumaCaller;
  execution?: ExecutionAttribution;
  reportDiagnostic?: (message: string) => void;
  signal?: AbortSignal;
  initialTell?: InitialCallTell;
  contractId?: string;
  observeAnswer?: boolean;
}>;

export type PreparedAkumaCall = Readonly<{ publication: PreparedCall; cwd: string }>;

/** Load and admit once, then allocate the coordinate before observer acquisition. */
export async function prepareAkumaCall(
  path: WorldRoot,
  configuration: AkumaConfiguration,
  input: AkumaCallLaunchInput,
  context: AkumaCallContext,
  spawn: BodyLauncher,
): Promise<PreparedAkumaCall> {
  decodeAkumaCaller(input.caller);
  const name = validateAkumaName(input.akumaName);
  const home = configuration.home === undefined ? {} : { home: configuration.home };
  const settings = configuration.settings ?? (await Settings.load({ cwd: path, ...home }));
  const akumaName = await loadPreparedArchetype({ name, cwd: path, ...home, settings });
  const recipe = Object.freeze({
    ...(akumaName.description === undefined ? {} : { description: akumaName.description }),
    provider: akumaName.provider,
    options: akumaName.options,
    bare: bareOption(input.bare) ?? false,
  });
  const cwd =
    input.cwd !== undefined && context.cwdCanonical === true ? input.cwd : await canonicalBirthCwd(input.cwd ?? path);
  const launch: BodyLauncher = async (child) =>
    await spawn({
      ...child,
      ...(input.contractId === undefined ? {} : { completion: { contractId: input.contractId } }),
    });
  try {
    const publication = await prepareCall({
      akumaName: akumaName.name,
      cwd,
      ...(input.caller === undefined ? {} : { caller: input.caller }),
      ...(input.execution === undefined ? {} : { execution: input.execution }),
      ...(input.reportDiagnostic === undefined ? {} : { reportDiagnostic: input.reportDiagnostic }),
      ...(input.initialTell === undefined ? {} : { initialTell: input.initialTell }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      world: path,
      recipe,
      spawn: async (child) =>
        await launch({
          ...child,
          ...(input.initiator === undefined ? {} : { birthInitiator: input.initiator }),
        }),
      admitInitialTell: async ({ id, initialTell, signal }) =>
        await new AkumaOwner(id, path).admitInitialTell(initialTell, {
          runtime: tellWakeRuntime(launch),
          observeAnswer: input.observeAnswer === true,
          ...(signal === undefined ? {} : { signal }),
        }),
    });
    return { publication, cwd };
  } catch (error) {
    // Provider admission retains the initiating caller's Archetype-classified refusal.
    if (error instanceof PreparedCallAdmissionError) {
      throw akumaNameError(
        akumaName.name,
        [akumaName.path],
        error.stage === "options" ? `is unsupported: ${error.diagnostic}` : `uses ${error.diagnostic}`,
      );
    }
    throw error;
  }
}

export async function publishAkumaCall(prepared: PreparedAkumaCall): Promise<AdmittedAkumaCall> {
  const result = await publishPreparedCall(prepared.publication);
  return {
    id: result.child.id,
    cwd: prepared.cwd,
    ...(result.tell === undefined ? {} : { tell: result.tell }),
    ...(result.failure === undefined ? {} : { failure: result.failure }),
    ...(result.failureStage === undefined ? {} : { failureStage: result.failureStage }),
  };
}
