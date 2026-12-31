import { z } from "zod";
import { waitReportSchema } from "../akuma/akuma-wait.js";
import { akumaObservationSchema } from "../akuma/selection-observation.js";
import { turnHistoryIdSchema } from "../akuma/projection.js";
import { debtIdSchema } from "../debt/identity.js";
import { debtMutationNormalResultSchema } from "../debt/operation-types.js";
import { contractIdSchema } from "../git/identity.js";
import { akumaAliasSchema } from "../identity/selector.js";
import { contractAkumaLinkSchema } from "../kanshi/report.js";
import { contractAfterEdgeSchema } from "../protocol/read/status.js";
import { gateReportSchema, unmetRequirementsSchema, verdictSchema } from "../protocol/result-leaves.js";
import { normalVerificationCheckSchema } from "../protocol/verify.js";
import { acceptsRepo } from "./keiyaku-coordinates.js";
import {
  verbDispositionIsError,
  verbs,
  type VerbCompletion,
  type VerbDisposition,
  type VerbName,
  type VerbOutput,
} from "./keiyaku-verbs.js";
import { forkNormalResultSchema, spawnNormalResultSchema } from "./akuma-creation.js";
import { continuationNormalReportSchema } from "./continuation.js";
import type { RepoContractReconcileReport } from "./reconcile.js";

const detail = z.string().exactOptional();
const strings = z.array(z.string()).exactOptional();
const phase = z.enum(["bound", "accepted", "abandoned"]);
const akumaShape = akumaObservationSchema.unwrap().shape;
const gateMap = z.record(z.string(), gateReportSchema.unwrap().shape.current).exactOptional();
const blockedBy = z.array(contractAfterEdgeSchema).min(1).readonly().exactOptional();
const accepted = { kind: z.literal("accepted"), contractId: contractIdSchema };
const bindSchema = z
  .strictObject({
    ...accepted,
    worktreePath: z.string().min(1).exactOptional(),
    createHooks: z.array(z.string().min(1)).min(1).readonly().exactOptional(),
    target: z.string().min(1).exactOptional(),
    overlaps: strings,
    detail,
  })
  .readonly();
const verifySchema = z
  .strictObject({
    ...accepted,
    verdict: verdictSchema,
    continuation: continuationNormalReportSchema.exactOptional(),
    placed: z.boolean().exactOptional(),
    reason: detail,
    unmet: unmetRequirementsSchema.exactOptional(),
    blockedBy,
    checks: z.array(normalVerificationCheckSchema).min(1).readonly(),
    detail,
  })
  .readonly();
const spawn = spawnNormalResultSchema.unwrap().shape;
const spawnSchema = z
  .strictObject({
    kind: spawn.kind,
    akumaId: spawn.akumaId,
    cwd: spawn.cwd,
    turn: spawn.turn,
    contract: spawn.contract,
    alias: spawn.alias,
    undelivered: spawn.undelivered,
    errors: spawn.errors,
    detail,
  })
  .readonly();
const waitContract = z
  .strictObject({
    kind: z.literal("contract"),
    id: contractIdSchema,
    state: z.enum(["changed", "accepted", "abandoned", "waiting", "missing", "unavailable"]),
    phase: phase.exactOptional(),
    gates: gateMap,
  })
  .readonly();
const waitAkuma = z
  .strictObject({
    kind: z.literal("akuma"),
    id: akumaShape.id,
    state: z.enum(["done", "failed", "canceled", "running", "waiting", "idle", "unavailable", "missing"]),
    life: z.enum(["stranded", "hung", "untidy", "killed"]).exactOptional(),
    turn: turnHistoryIdSchema.exactOptional(),
    turnTiming: akumaShape.turnTiming,
    alias: akumaAliasSchema.exactOptional(),
    answer: detail,
    reason: detail,
    pending: z.literal(true).exactOptional(),
    report: waitReportSchema.exactOptional(),
    recent: strings,
    detail,
  })
  .readonly();
const contractStatus = z
  .strictObject({
    kind: z.literal("contract"),
    id: contractIdSchema,
    title: z.string().min(1).exactOptional(),
    phase,
    worktree: z.string().min(1).exactOptional(),
    worktreeState: z.enum(["clean", "dirty", "unavailable", "unappointed"]),
    target: detail,
    behind: z.union([z.number().int().nonnegative(), z.literal("unknown")]).exactOptional(),
    delivered: detail,
    conflicts: strings,
    gates: gateMap,
    blockedBy,
    requiredBy: z.array(contractIdSchema).readonly().exactOptional(),
    debt: debtIdSchema.exactOptional(),
    akumas: z.array(contractAkumaLinkSchema).min(1).readonly().exactOptional(),
    detail,
  })
  .readonly();
const reconcileContract = z
  .strictObject({ contractId: contractIdSchema, warnings: z.array(z.string()).readonly().exactOptional() })
  .readonly();
const akumaStatus = z
  .strictObject({
    kind: z.literal("akuma"),
    id: akumaShape.id,
    life: akumaShape.life,
    cwd: akumaShape.cwd,
    contract: akumaShape.contract,
    turn: akumaShape.turn,
    turnTiming: akumaShape.turnTiming,
    latestReport: akumaShape.latestReport,
    latestSaid: z.string().exactOptional(),
    omittedBeforeReport: akumaShape.omittedBeforeReport,
    omittedBeforeSaid: akumaShape.omittedBeforeSaid,
    omitted: akumaShape.omitted,
    pending: z.number().int().positive().exactOptional(),
    awaiting: strings,
    recent: strings,
    answer: z.string().exactOptional(),
    detail,
  })
  .readonly();

/** Model routing answers retain native judgments in compact form. */
export const modelOutputSchemas = {
  bind: bindSchema,
  verify: verifySchema,
  spawn: spawnSchema,
  fork: forkNormalResultSchema,
  wait: z.strictObject({ kind: z.literal("wait"), members: z.array(z.union([waitContract, waitAkuma])) }).readonly(),
  status: z.union([contractStatus, akumaStatus]),
  reconcile: z.discriminatedUnion("kind", [
    reconcileContract
      .unwrap()
      .extend({ kind: z.literal("contract") })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("world"),
        contracts: z.array(reconcileContract).exactOptional(),
        upgradedHearts: z.number().int().positive().exactOptional(),
      })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("akuma"),
        akumaId: akumaShape.id,
        upgradedHearts: z.literal(1).exactOptional(),
      })
      .readonly(),
  ]),
  "debt.add": debtMutationNormalResultSchema,
} as const;

const hash = /^[0-9a-f]{40}$/u;
const shortHash = (value: string | null | undefined) =>
  value === undefined || value === null || !hash.test(value) ? value : value.slice(0, 7);
const shortRequirement = (requirement: string) => {
  const match = /^verification:sha256:([0-9a-f]+)$/u.exec(requirement);
  return match === null ? requirement : `verification:${match[1]!.slice(0, 7)}`;
};
const projectPhase = (value: "bound" | "claimed" | "abandoned") => (value === "claimed" ? "accepted" : value);
const detailText = (lines: readonly string[]) => (lines.length === 0 ? undefined : lines.join("\n"));
const formatGates = (gates: readonly { gate: string; current: string }[] | undefined) =>
  gates === undefined ? undefined : Object.fromEntries(gates.map(({ gate, current }) => [gate, current]));
const field = (name: string, value: string | number | null | undefined) =>
  value === undefined ? [] : [`${name}: ${value}`];
const warningLines = (warnings?: readonly string[]) => (warnings ?? []).map((warning) => `warning: ${warning}`);

// The wire declaration selects fields; trusted native values are not parsed again.
function wireFields(schema: z.ZodReadonly<z.ZodObject>, fields: Record<string, unknown>) {
  return Object.fromEntries(
    Object.keys(schema.unwrap().shape).flatMap((key) => (fields[key] === undefined ? [] : [[key, fields[key]]])),
  );
}

type Accepted<K extends "bind" | "verify"> = Extract<VerbOutput<K>, { kind: "accepted" }>;
const snapshotLines = (snapshots: Accepted<"bind">["recoverySnapshots"]) =>
  (snapshots ?? []).map(
    ({ contractId, snapshot }) =>
      `recovery snapshot${contractId === undefined ? "" : ` ${contractId}`}: ${shortHash(snapshot)}`,
  );

function formatBind(input: Accepted<"bind">) {
  const { overlaps, recoverySnapshots, warnings } = input;
  return wireFields(bindSchema, {
    ...input,
    overlaps: overlaps?.map(
      ({ contractId, patterns }) =>
        `${contractId}: ${patterns.map(({ mine, theirs, relation }) => `${mine} <-> ${theirs}${relation === undefined ? "" : ` (${relation})`}`).join("; ")}`,
    ),
    detail: detailText([...snapshotLines(recoverySnapshots), ...warningLines(warnings)]),
  });
}

type VerifyInput = Accepted<"verify">;
function placementDetail(placement: VerifyInput["placement"]) {
  if (placement === undefined) return [];
  return [
    ...field("target", placement.target),
    ...(placement.placed
      ? [
          ...field("after", shortHash(placement.after)),
          ...field("before", shortHash(placement.before)),
          ...field("diff", placement.diff),
        ]
      : [...field("expected", shortHash(placement.expected)), ...field("observed", shortHash(placement.observed))]),
  ];
}
function shortCheck<Item extends { requirement: string }>(item: Item) {
  return { ...item, requirement: shortRequirement(item.requirement) };
}
function formatVerify(input: VerifyInput) {
  const { checks, placement, recoverySnapshots, warnings } = input;
  const unplaced = placement?.placed === false ? placement : undefined;
  return wireFields(verifySchema, {
    ...input,
    placed: placement?.placed,
    reason: unplaced?.reason,
    unmet: unplaced?.unmet?.map(shortCheck),
    blockedBy: unplaced?.blockedBy,
    checks: checks.map(shortCheck),
    detail: detailText([...placementDetail(placement), ...snapshotLines(recoverySnapshots), ...warningLines(warnings)]),
  });
}

type Status = VerbOutput<"status">;
type ContractStatus = Extract<Status, { kind: "contract" }>;
type AkumaStatus = Extract<Status, { kind: "akuma" }>;
function formatGateDetail(item: NonNullable<ContractStatus["gateDetails"]>[number]) {
  const { gate, index, requirement, current } = item;
  const reason = current.reason;
  const facts = [
    ...field("verdict", current.verdict),
    ...field("at", current.at),
    ...field("summary", current.summary),
    ...field("prior", current.priorVerdict),
    ...(reason === undefined
      ? []
      : [
          reason.kind,
          ...field("target", reason.target),
          ...field("previous change", shortHash(reason.previousChange)),
          ...field("current change", shortHash(reason.currentChange)),
          ...field("previous snapshot", shortHash(reason.previousSnapshot)),
          ...field("current snapshot", shortHash(reason.currentSnapshot)),
        ]),
  ];
  return `${gate}${index === undefined ? "" : ` #${index}`} (${shortRequirement(requirement)}): ${current.kind}${facts.length ? ` - ${facts.join("; ")}` : ""}`;
}

function formatContractStatus(input: ContractStatus) {
  const {
    phase,
    targetBehind,
    delivered,
    conflicts,
    gates,
    targetHead,
    expectedTargetHead,
    integration,
    gateDetails,
    abandonNote,
    warnings,
  } = input;
  return wireFields(contractStatus, {
    ...input,
    phase: projectPhase(phase),
    behind: targetBehind,
    delivered: shortHash(delivered),
    gates: formatGates(gates),
    detail: detailText([
      ...field("target head", shortHash(targetHead)),
      ...(expectedTargetHead === targetHead ? [] : field("expected target head", shortHash(expectedTargetHead))),
      ...field("integration", shortHash(integration)),
      ...(conflicts?.length === 0 ? ["conflicts: none (merge in progress)"] : []),
      ...(gateDetails?.map(formatGateDetail) ?? []),
      ...field("abandon note", abandonNote),
      ...warningLines(warnings),
    ]),
  });
}

export function surveillanceSummary(
  owners: readonly string[] | undefined,
  owner?: string,
  scope: "all" | "watching" = "all",
): string | undefined {
  if (owners === undefined) return undefined;
  if (owner !== undefined && owners.includes(owner))
    return owners.length === 1 ? "watching" : `watching (${owners.length})`;
  if (scope === "watching") return undefined;
  if (owner === undefined) return `${owners.length} watcher${owners.length === 1 ? "" : "s"}`;
  return owners.length === 0 ? "not watching" : `not watching (${owners.length})`;
}

const recentPrefix: Record<NonNullable<AkumaStatus["recent"]>[number]["kind"], string> = {
  report: "",
  said: "▎ ",
  thought: "think  ",
  canceled: "○ ",
  tool: "",
  note: "note  ",
  surveillance: "",
  running: "? ",
  failed: "! ",
  done: "✓ ",
  input: "▸ ",
  pending: "⧗ ",
};

function formatRecent(item: NonNullable<AkumaStatus["recent"]>[number]): string {
  return `${item.address ?? `#${item.id}`}: ${recentPrefix[item.kind]}${item.text}`;
}

type Recent = NonNullable<AkumaStatus["recent"]>;
function recentLines(recent: Recent) {
  return recent.length === 0 ? undefined : recent.map(formatRecent);
}
function outcomeLines(outcome: AkumaStatus["outcome"], previous = false) {
  if (outcome === undefined) return [];
  const headline = previous ? `last ${outcome.turn} (${outcome.state})` : `outcome ${outcome.turn}: ${outcome.state}`;
  return [`${headline} at ${outcome.at}${"reason" in outcome ? ` - ${outcome.reason}` : ""}`];
}

function formatAkumaStatus(input: AkumaStatus, owner?: string) {
  const {
    turnTiming,
    outcome,
    activityId,
    activity,
    lastActivityAt,
    awaiting,
    latestReport,
    latestSaid,
    pending,
    surveillants,
    provider,
    model,
    warnings,
  } = input;
  const recent = (input.recent ?? []).filter(
    ({ id, text, address }) => text !== "" && id !== awaiting?.id && (!latestReport || address !== latestReport.id),
  );
  const represented =
    activityId !== undefined &&
    (latestSaid?.id === activityId || input.recent?.some((item) => item.id === activityId) === true);
  return wireFields(akumaStatus, {
    ...input,
    pending: pending?.length,
    awaiting: awaiting?.requests.map(
      (request) =>
        `permission #${awaiting.id} [${request.id}]${request.tool === undefined ? "" : ` ${request.tool}`}: ${request.action}${request.resources.length ? ` (${request.resources.join(", ")})` : ""}${awaiting.clipped ? " - clipped" : ""}`,
    ),
    latestSaid:
      latestSaid === undefined || recent.some(({ id }) => id === latestSaid.id) ? undefined : formatRecent(latestSaid),
    recent: recentLines(recent),
    answer: outcome !== undefined && "answer" in outcome ? outcome.answer : undefined,
    detail: detailText([
      ...field("surveillance", surveillanceSummary(surveillants, owner)),
      ...field("provider", model === undefined ? provider : `${provider} (${model})`),
      ...(represented ? [] : [...field("activity", activity), ...field("activity id", activityId)]),
      ...(turnTiming === undefined ? field("last activity at", lastActivityAt) : []),
      ...outcomeLines(outcome),
      ...warningLines(warnings),
    ]),
  });
}

type WaitInput = VerbOutput<"wait">;
type WaitMember = WaitInput["members"][number];
function formatWaitMember(member: WaitMember) {
  if ("contract" in member) {
    const { contract, phase, gates } = member;
    return wireFields(waitContract, {
      ...member,
      kind: "contract",
      id: contract,
      phase: phase === undefined ? undefined : projectPhase(phase),
      gates: formatGates(gates),
    });
  }
  const events = "events" in member ? member.events : undefined;
  const unavailable = events !== undefined && "reason" in events ? events.reason : undefined;
  const recent = events !== undefined && !("reason" in events) ? events.filter(({ text }) => text !== "") : [];
  return wireFields(waitAkuma, {
    ...member,
    kind: "akuma",
    id: member.akuma,
    turnTiming: member.state === "running" ? member.turnTiming : undefined,
    recent: recentLines(recent),
    detail: detailText([
      ...outcomeLines("last" in member ? member.last : undefined, true),
      ...field("unavailable", unavailable),
    ]),
  });
}

function formatSpawn(input: VerbOutput<"spawn">) {
  const { previousAkumaId, warnings } = input;
  return wireFields(spawnSchema, {
    ...input,
    detail: detailText([
      ...(previousAkumaId === undefined ? [] : [`replaced alias on ${previousAkumaId}`]),
      ...warningLines(warnings),
    ]),
  });
}

function formatReconcile(value: VerbOutput<"reconcile">) {
  const contract = (report: RepoContractReconcileReport) => wireFields(reconcileContract, report);
  const { kind } = value;
  if (kind === "contract") return { kind, ...contract(value) };
  if (kind !== "world") return value;
  return {
    kind,
    ...(value.contracts === undefined ? {} : { contracts: value.contracts.map(contract) }),
    ...(value.upgradedHearts === undefined ? {} : { upgradedHearts: value.upgradedHearts }),
  };
}

export function projectModelOutput(name: keyof typeof modelOutputSchemas, value: unknown, owner?: string): unknown {
  if (value === null || typeof value !== "object") return value;
  const kind = "kind" in value ? value.kind : undefined;
  if ((name === "bind" || name === "verify") && kind !== "accepted") return value;
  if (name === "status" && kind !== "contract" && kind !== "akuma") return value;
  switch (name) {
    case "bind":
      return formatBind(value as Accepted<"bind">);
    case "verify":
      return formatVerify(value as VerifyInput);
    case "spawn":
      return formatSpawn(value as VerbOutput<"spawn">);
    case "wait":
      return { kind: "wait", members: (value as WaitInput).members.map(formatWaitMember) };
    case "reconcile":
      return formatReconcile(value as VerbOutput<"reconcile">);
    case "status":
      return kind === "contract"
        ? formatContractStatus(value as ContractStatus)
        : formatAkumaStatus(value as AkumaStatus, owner);
    default:
      return value;
  }
}

export function hasOutputSchema(name: string): name is keyof typeof modelOutputSchemas {
  return Object.hasOwn(modelOutputSchemas, name);
}

export function modelToolOutput(
  name: VerbName,
  completion: VerbCompletion<unknown>,
  disposition: VerbDisposition,
  exceptionalSpawn?: VerbOutput<"spawn">,
  owner?: string,
) {
  const isError = verbDispositionIsError(disposition);
  const value =
    completion.kind === "returned"
      ? completion.value
      : name === "spawn" && exceptionalSpawn?.kind === "failed"
        ? exceptionalSpawn
        : undefined;
  return value !== undefined && hasOutputSchema(name) && (!isError || name === "spawn")
    ? { isError: false, structuredContent: JSON.parse(JSON.stringify(projectModelOutput(name, value, owner))) }
    : { isError };
}

const excluded = new Set<VerbName>(["nuke", "settings", "debt.doctor", "debt.addDocument"]);

const coordinate = z
  .string()
  .refine((value) => /\S/u.test(value), "must be a nonblank string")
  .exactOptional();

const coordinates = {
  cwd: coordinate,
  repo: coordinate,
};

export function modelCoordinates(name: VerbName) {
  return z.strictObject(acceptsRepo(name) ? coordinates : { cwd: coordinates.cwd });
}

/** Extend the authored strict business object without dropping pure refinements. */
export function modelInputSchema(input: z.core.$ZodType, worldOnly = false): z.ZodType {
  const business = input instanceof z.ZodReadonly ? input.unwrap() : input;
  if (!(business instanceof z.ZodObject) || !(business.def.catchall instanceof z.ZodNever))
    throw new Error("MCP business inputs must be strict objects");
  for (const key of Object.keys(coordinates)) {
    if (Object.hasOwn(business.shape, key)) throw new Error(`MCP coordinate collides with business field: ${key}`);
  }
  return business.safeExtend(worldOnly ? { cwd: coordinates.cwd } : coordinates);
}

type JsonSchema = z.core.JSONSchema.BaseSchema;

function stripOutputConstraints(jsonSchema: JsonSchema) {
  if (
    jsonSchema.type === "string" &&
    (typeof jsonSchema.const === "string" ||
      (jsonSchema.enum !== undefined && jsonSchema.enum.every((value) => typeof value === "string")))
  )
    delete jsonSchema.type;
  delete jsonSchema.minItems;
  delete jsonSchema.maxItems;
  delete jsonSchema.minLength;
  delete jsonSchema.exclusiveMinimum;
  delete jsonSchema.minimum;
  delete jsonSchema.maximum;
}

/** Zod visits schema positions; authored const/default JSON is not traversed. */
export function modelJsonSchema(schema: z.ZodType, position: "input" | "output" = "input"): JsonSchema {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
    io: "input",
    override: ({ jsonSchema }) => {
      delete jsonSchema.$schema;
      if (typeof jsonSchema.readOnly === "boolean") delete jsonSchema.readOnly;
      delete jsonSchema.pattern;
      if (
        jsonSchema.additionalProperties === false ||
        (jsonSchema.type === "object" &&
          jsonSchema.properties === undefined &&
          typeof jsonSchema.additionalProperties === "object" &&
          Object.keys(jsonSchema.additionalProperties).length === 0)
      )
        delete jsonSchema.additionalProperties;
      if (
        typeof jsonSchema.propertyNames === "object" &&
        jsonSchema.propertyNames.type === "string" &&
        Object.keys(jsonSchema.propertyNames).length === 1
      )
        delete jsonSchema.propertyNames;
      if (position === "output") {
        stripOutputConstraints(jsonSchema);
      } else if (jsonSchema.type === "integer" && jsonSchema.maximum === Number.MAX_SAFE_INTEGER) {
        delete jsonSchema.maximum;
      }
      if (
        jsonSchema.anyOf?.every((branch) => typeof branch === "object" && branch.type === "string") &&
        jsonSchema.anyOf.some((branch) => typeof branch === "object" && Object.keys(branch).length === 1) &&
        (jsonSchema.type === undefined || jsonSchema.type === "string")
      ) {
        delete jsonSchema.anyOf;
        jsonSchema.type = "string";
      }
    },
  });
  return json;
}

export function describeModelTools() {
  const entries = Object.entries(verbs).filter(([name]) => !excluded.has(name as VerbName));
  return entries.map(([name, entry]) => {
    const schema = modelJsonSchema(modelInputSchema(entry.input, !acceptsRepo(name as VerbName)));
    const outputSchema = hasOutputSchema(name) ? modelJsonSchema(modelOutputSchemas[name], "output") : undefined;
    return {
      verb: name as VerbName,
      name: name.replaceAll(".", "_"),
      description: entry.description,
      inputSchema: { ...schema, type: "object" },
      ...(outputSchema === undefined ? {} : { outputSchema: { ...outputSchema, type: "object" } }),
      annotations: { readOnlyHint: entry.effect === "read", destructiveHint: entry.effect === "destroy" },
    };
  });
}
