import { z } from "zod";
import { acceptsRepo } from "./keiyaku-coordinates.js";
import {
  verbDispositionIsError,
  verbs,
  type VerbCompletion,
  type VerbDisposition,
  type VerbName,
  type VerbOutput,
} from "./keiyaku-verbs.js";

const detail = z.string().exactOptional();
const strings = z.array(z.string()).exactOptional();
const phase = z.enum(["bound", "accepted", "abandoned"]);
const statusSchemas = verbs.status.normal.options;
const contractShape = statusSchemas[0].unwrap();
const akumaShape = statusSchemas[1].unwrap();
const ownerGateStates = contractShape.shape.gates.unwrap().unwrap().element.unwrap().shape.current;
const gateMap = z.record(z.string(), ownerGateStates).exactOptional();
const bindSchema = verbs.bind.normal
  .unwrap()
  .pick({ kind: true, contractId: true, worktreePath: true, createHooks: true, target: true })
  .extend({ overlaps: strings, detail })
  .readonly();
const verifyShape = verbs.verify.normal.unwrap();
const verifySchema = verifyShape
  .pick({ kind: true, contractId: true, verdict: true, continuation: true })
  .extend({
    placed: z.boolean().exactOptional(),
    reason: z.string().exactOptional(),
    unmet: strings,
    blockedBy: strings,
    checks: z.array(z.string()),
    detail,
  })
  .readonly();
const spawnShape = verbs.spawn.normal.unwrap();
const spawnSchema = spawnShape
  .omit({ tellId: true, answerState: true, answer: true, completedAt: true, previousAkumaId: true, warnings: true })
  .extend({ detail })
  .readonly();
const waitSchema = verbs.wait.normal.unwrap();
const waitMembers = waitSchema.shape.members.unwrap().element.options;
const contractMember = waitMembers[0].unwrap();
const akumaMember = waitMembers[1].unwrap();
const waitContract = z
  .strictObject({
    kind: z.literal("contract"),
    id: contractMember.shape.contract,
    state: contractMember.shape.state,
    phase: phase.exactOptional(),
    gates: gateMap,
  })
  .readonly();
const waitAkuma = z
  .strictObject({
    kind: z.literal("akuma"),
    id: akumaMember.shape.akuma,
    state: akumaMember.shape.state,
    life: akumaMember.shape.life,
    turn: akumaMember.shape.turn,
    turnTiming: akumaMember.shape.turnTiming,
    alias: akumaMember.shape.alias,
    answer: akumaMember.shape.answer,
    reason: akumaMember.shape.reason,
    pending: akumaMember.shape.pending,
    report: z.string().exactOptional(),
    recent: strings,
    detail,
  })
  .readonly();
const contractStatus = z
  .strictObject({
    kind: z.literal("contract"),
    id: contractShape.shape.id,
    title: contractShape.shape.title,
    phase,
    worktree: contractShape.shape.worktree,
    worktreeState: contractShape.shape.worktreeState,
    target: contractShape.shape.target,
    behind: contractShape.shape.targetBehind,
    delivered: z.string().exactOptional(),
    conflicts: strings,
    gates: gateMap,
    blockedBy: strings,
    requiredBy: contractShape.shape.requiredBy,
    debt: contractShape.shape.debt,
    akumas: strings,
    detail,
  })
  .readonly();
const reconcileContract = z
  .strictObject({ contractId: contractShape.shape.id, warnings: z.array(z.string()).readonly().exactOptional() })
  .readonly();
const akumaStatus = z
  .strictObject({
    kind: z.literal("akuma"),
    id: akumaShape.shape.id,
    life: akumaShape.shape.life,
    cwd: akumaShape.shape.cwd,
    contract: akumaShape.shape.contract,
    turn: akumaShape.shape.turn,
    turnTiming: akumaShape.shape.turnTiming,
    latestReport: akumaShape.shape.latestReport,
    latestSaid: z.string().exactOptional(),
    omittedBeforeReport: akumaShape.shape.omittedBeforeReport,
    omittedBeforeSaid: akumaShape.shape.omittedBeforeSaid,
    omitted: akumaShape.shape.omitted,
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
  fork: verbs.fork.normal,
  wait: waitSchema
    .pick({ kind: true })
    .extend({ members: z.array(z.union([waitContract, waitAkuma])) })
    .readonly(),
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
        akumaId: akumaShape.shape.id,
        upgradedHearts: z.literal(1).exactOptional(),
      })
      .readonly(),
  ]),
  "debt.add": verbs["debt.add"].normal,
} as const;

const hash = /^[0-9a-f]{40}$/u;
const shortHash = (value: string | null | undefined) =>
  value === undefined || value === null || !hash.test(value) ? value : value.slice(0, 7);
const shortRequirement = (requirement: string) => {
  const match = /^verification:sha256:([0-9a-f]+)$/u.exec(requirement);
  return match === null ? requirement : `verification:${match[1]!.slice(0, 7)}`;
};
const projectPhase = (value: "bound" | "claimed" | "abandoned") => (value === "claimed" ? "accepted" : value);
const presentDetail = (segments: readonly string[]) => (segments.length ? { detail: segments.join("\n") } : {});
const formatGates = (gates: readonly { gate: string; current: string }[] | undefined) =>
  gates === undefined ? undefined : Object.fromEntries(gates.map(({ gate, current }) => [gate, current]));
const field = (name: string, value: string | number | null | undefined) =>
  value === undefined ? [] : [`${name}: ${value}`];
const snapshotLines = (snapshots: z.output<typeof verbs.bind.normal>["recoverySnapshots"]) =>
  snapshots?.map(
    ({ contractId, snapshot }) =>
      `recovery snapshot${contractId === undefined ? "" : ` ${contractId}`}: ${shortHash(snapshot)}`,
  );

type VerifyInput = z.output<typeof verbs.verify.normal>;
type Placement = NonNullable<VerifyInput["placement"]>;
type Unmet = NonNullable<Extract<Placement, { placed: false }>["unmet"]>[number];

const unmetText = (item: Unmet) =>
  `${item.gate}${item.index === undefined ? "" : ` #${item.index}`} (${shortRequirement(item.requirement)}): ${item.state}${item.staleReason === undefined ? "" : ` - ${item.staleReason}`}${item.summary === undefined ? "" : ` - ${item.summary}`}`;
const placementDetail = (placement: Placement | undefined) => {
  if (placement === undefined) return [];
  if (placement.placed)
    return [
      ...field("target", placement.target),
      ...field("after", shortHash(placement.after)),
      ...field("before", shortHash(placement.before)),
      ...field("diff", placement.diff),
    ];
  return [
    ...field("target", placement.target),
    ...field("expected", shortHash(placement.expected)),
    ...field("observed", shortHash(placement.observed)),
  ];
};
const checkText = (check: VerifyInput["checks"][number]) =>
  `#${check.index} (${shortRequirement(check.requirement)}): ${check.status} (${check.admission})${check.retainedPath === undefined ? "" : ` - retained: ${check.retainedPath}`}${check.summary === undefined ? "" : ` - ${check.summary}`}`;

function formatBind(input: z.output<typeof verbs.bind.normal>) {
  const { overlaps, recoverySnapshots, warnings, ...rest } = input;
  return {
    ...rest,
    ...(overlaps === undefined
      ? {}
      : {
          overlaps: overlaps.map(
            ({ contractId, patterns }) =>
              `${contractId}: ${patterns.map(({ mine, theirs, relation }) => `${mine} <-> ${theirs}${relation === undefined ? "" : ` (${relation})`}`).join("; ")}`,
          ),
        }),
    ...presentDetail([
      ...(snapshotLines(recoverySnapshots) ?? []),
      ...(warnings?.map((warning) => `warning: ${warning}`) ?? []),
    ]),
  };
}

function formatVerify(input: VerifyInput) {
  const { kind, contractId, verdict, checks, placement, continuation } = input;
  const unplaced = placement?.placed === false ? placement : undefined;
  return {
    kind,
    contractId,
    verdict,
    ...(placement === undefined ? {} : { placed: placement.placed }),
    ...(unplaced === undefined ? {} : { reason: unplaced.reason }),
    ...(unplaced?.unmet === undefined ? {} : { unmet: unplaced.unmet.map(unmetText) }),
    ...(unplaced?.blockedBy === undefined
      ? {}
      : { blockedBy: unplaced.blockedBy.map((item) => `${item.contractId}: ${item.state}`) }),
    checks: checks.map(checkText),
    ...(continuation === undefined ? {} : { continuation }),
    ...presentDetail([
      ...placementDetail(placement),
      ...(snapshotLines(input.recoverySnapshots) ?? []),
      ...(input.warnings?.map((warning) => `warning: ${warning}`) ?? []),
    ]),
  };
}

type Status = z.output<typeof verbs.status.normal>;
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
type Awaiting = NonNullable<AkumaStatus["awaiting"]>;
const permissionLine = (awaiting: Awaiting, request: Awaiting["requests"][number]) =>
  `permission #${awaiting.id} [${request.id}]${request.tool === undefined ? "" : ` ${request.tool}`}: ${request.action}${request.resources.length ? ` (${request.resources.join(", ")})` : ""}${awaiting.clipped ? " - clipped" : ""}`;
function formatContractStatus(input: ContractStatus) {
  const { kind, id, conflicts, gates } = input;
  return {
    kind,
    id,
    ...(input.title === undefined ? {} : { title: input.title }),
    phase: projectPhase(input.phase),
    worktreeState: input.worktreeState,
    ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
    ...(input.target === undefined ? {} : { target: input.target }),
    ...(input.targetBehind === undefined || input.targetBehind === 0 ? {} : { behind: input.targetBehind }),
    ...(input.delivered === undefined ? {} : { delivered: shortHash(input.delivered) }),
    ...(conflicts === undefined ? {} : { conflicts }),
    ...(gates === undefined ? {} : { gates: formatGates(gates) }),
    ...(input.blockedBy === undefined
      ? {}
      : { blockedBy: input.blockedBy.map((item) => `${item.contractId}: ${item.state}`) }),
    ...(input.requiredBy === undefined ? {} : { requiredBy: input.requiredBy }),
    ...(input.debt === undefined ? {} : { debt: input.debt }),
    ...(input.akumas === undefined
      ? {}
      : {
          akumas: input.akumas.map(
            (item) => `${item.id}${item.aliases === undefined ? "" : ` (${item.aliases.join(", ")})`}`,
          ),
        }),
    ...presentDetail([
      ...field("target head", shortHash(input.targetHead)),
      ...(input.expectedTargetHead === input.targetHead
        ? []
        : field("expected target head", shortHash(input.expectedTargetHead))),
      ...field("integration", shortHash(input.integration)),
      ...(conflicts !== undefined && conflicts.length === 0 ? ["conflicts: none (merge in progress)"] : []),
      ...(input.gateDetails?.map(formatGateDetail) ?? []),
      ...field("abandon note", input.abandonNote),
      ...(input.warnings?.map((warning) => `warning: ${warning}`) ?? []),
    ]),
  };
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

function akumaStatusDetail(input: AkumaStatus, represented: boolean, owner?: string) {
  const { turnTiming, outcome, warnings } = input;
  return presentDetail([
    ...field("surveillance", surveillanceSummary(input.surveillants, owner)),
    ...field("provider", input.model === undefined ? input.provider : `${input.provider} (${input.model})`),
    ...(represented ? [] : field("activity", input.activity)),
    ...(represented ? [] : field("activity id", input.activityId)),
    ...(turnTiming === undefined ? field("last activity at", input.lastActivityAt) : []),
    ...(outcome === undefined
      ? []
      : [
          `outcome ${outcome.turn}: ${outcome.state} at ${outcome.at}${"reason" in outcome ? ` - ${outcome.reason}` : ""}`,
        ]),
    ...(warnings?.map((warning) => `warning: ${warning}`) ?? []),
  ]);
}

function akumaStatusTimeline(input: AkumaStatus) {
  const { awaiting, latestReport, latestSaid, omittedBeforeReport, omittedBeforeSaid, omitted } = input;
  const recent = (input.recent ?? []).filter(
    ({ id, text, address }) => text !== "" && id !== awaiting?.id && (!latestReport || address !== latestReport.id),
  );
  return {
    ...(omittedBeforeReport === undefined ? {} : { omittedBeforeReport }),
    ...(latestReport === undefined ? {} : { latestReport }),
    ...(omittedBeforeSaid === undefined ? {} : { omittedBeforeSaid }),
    ...(latestSaid === undefined || recent.some(({ id }) => id === latestSaid.id)
      ? {}
      : { latestSaid: formatRecent(latestSaid) }),
    ...(omitted === undefined ? {} : { omitted }),
    ...(recent.length === 0 ? {} : { recent: recent.map(formatRecent) }),
  };
}

function formatAkumaStatus(input: AkumaStatus, owner?: string) {
  const { kind, id, life, cwd, awaiting, turnTiming, outcome, activityId } = input;
  const represented =
    activityId !== undefined &&
    (input.latestSaid?.id === activityId || input.recent?.some((item) => item.id === activityId) === true);
  return {
    kind,
    id,
    life,
    cwd,
    ...(input.contract === undefined ? {} : { contract: input.contract }),
    ...(input.turn === undefined ? {} : { turn: input.turn }),
    ...(turnTiming === undefined ? {} : { turnTiming }),
    ...(input.pending === undefined ? {} : { pending: input.pending.length }),
    ...(awaiting === undefined
      ? {}
      : { awaiting: awaiting.requests.map((request) => permissionLine(awaiting, request)) }),
    ...akumaStatusTimeline(input),
    ...(outcome !== undefined && "answer" in outcome ? { answer: outcome.answer } : {}),
    ...akumaStatusDetail(input, represented, owner),
  };
}

type WaitInput = VerbOutput<"wait">;
type WaitMember = WaitInput["members"][number];
type AkumaMember = Extract<WaitMember, { akuma: string }>;
function formatWaitContract(member: Extract<WaitMember, { contract: string }>) {
  const { contract, state, phase: nativePhase, gates } = member;
  return {
    kind: "contract",
    id: contract,
    state,
    ...(nativePhase === undefined ? {} : { phase: projectPhase(nativePhase) }),
    ...(gates === undefined ? {} : { gates: formatGates(gates) }),
  };
}
function waitAkumaFacts(member: AkumaMember) {
  return {
    ...("life" in member && member.life !== undefined ? { life: member.life } : {}),
    ...("turn" in member && member.turn !== undefined ? { turn: member.turn } : {}),
    ...(member.state === "running" && member.turnTiming !== undefined ? { turnTiming: member.turnTiming } : {}),
    ...(member.alias === undefined ? {} : { alias: member.alias }),
    ...("answer" in member && member.answer !== undefined ? { answer: member.answer } : {}),
    ...("reason" in member && member.reason !== undefined ? { reason: member.reason } : {}),
    ...("pending" in member && member.pending !== undefined ? { pending: member.pending } : {}),
  };
}
function formatWaitAkuma(member: AkumaMember) {
  const events = "events" in member ? member.events : undefined;
  const last = "last" in member ? member.last : undefined;
  const report = member.report;
  const recent =
    events !== undefined && Array.isArray(events)
      ? events.filter(({ text }) => text !== "").map(formatRecent)
      : undefined;
  const unavailable = events !== undefined && "reason" in events ? events.reason : undefined;
  return {
    kind: "akuma",
    id: member.akuma,
    state: member.state,
    ...waitAkumaFacts(member),
    ...(report === undefined ? {} : { report: `${report.report}: ${report.text}` }),
    ...(recent === undefined || recent.length === 0 ? {} : { recent }),
    ...presentDetail([
      ...(last === undefined
        ? []
        : [`last ${last.turn} (${last.state}) at ${last.at}${"reason" in last ? ` - ${last.reason}` : ""}`]),
      ...(unavailable === undefined ? [] : [`unavailable: ${unavailable}`]),
    ]),
  };
}
function formatWait(input: WaitInput) {
  return {
    kind: input.kind,
    members: input.members.map((member) =>
      "contract" in member ? formatWaitContract(member) : formatWaitAkuma(member),
    ),
  };
}

function formatSpawn(input: z.output<typeof verbs.spawn.normal>) {
  const {
    tellId: _tellId,
    answerState: _answerState,
    answer: _answer,
    completedAt: _completedAt,
    previousAkumaId,
    warnings,
    ...rest
  } = input;
  return {
    ...rest,
    ...presentDetail([
      ...(previousAkumaId === undefined ? [] : [`replaced alias on ${previousAkumaId}`]),
      ...(warnings?.map((warning) => `warning: ${warning}`) ?? []),
    ]),
  };
}

function formatReconcile(value: VerbOutput<"reconcile">) {
  const contract = ({ contractId, warnings }: z.output<typeof reconcileContract>) => ({
    contractId,
    ...(warnings === undefined ? {} : { warnings }),
  });
  if (value.kind === "contract") return { kind: value.kind, ...contract(value) };
  if (value.kind !== "world") return value;
  const { kind, contracts, upgradedHearts } = value;
  return {
    kind,
    ...(contracts === undefined ? {} : { contracts: contracts.map(contract) }),
    ...(upgradedHearts === undefined ? {} : { upgradedHearts }),
  };
}

export function projectModelOutput(name: keyof typeof modelOutputSchemas, value: unknown, owner?: string): unknown {
  if (value === null || typeof value !== "object") return value;
  const kind = "kind" in value ? value.kind : undefined;
  if ((name === "bind" || name === "verify") && kind !== "accepted") return value;
  if (name === "status" && kind !== "contract" && kind !== "akuma") return value;
  switch (name) {
    case "bind":
      return formatBind(value as z.output<typeof verbs.bind.normal>);
    case "verify":
      return formatVerify(value as z.output<typeof verbs.verify.normal>);
    case "spawn":
      return formatSpawn(value as z.output<typeof verbs.spawn.normal>);
    case "wait":
      return formatWait(value as VerbOutput<"wait">);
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
