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

const lines = z.array(z.string()).exactOptional();
const gateMap = z.record(z.string(), z.string()).exactOptional();
const bindSchema = verbs.bind.normal.unwrap().extend({ overlaps: lines, recoverySnapshots: lines }).readonly();
const verifySchema = verbs.verify.normal
  .unwrap()
  .pick({ kind: true, contractId: true, snapshot: true, verdict: true })
  .extend({ placed: z.boolean().exactOptional(), checks: z.array(z.string()), details: lines })
  .readonly();
const waitSchema = verbs.wait.normal.unwrap();
const waitMembers = waitSchema.shape.members.unwrap().element.options;
const waitContract = waitMembers[0]
  .unwrap()
  .pick({ contract: true, state: true, phase: true })
  .extend({ gates: gateMap })
  .readonly();
const waitAkuma = waitMembers[1]
  .unwrap()
  .pick({ akuma: true, state: true, life: true, turn: true, answer: true, reason: true, pending: true })
  .extend({ report: z.string().exactOptional(), details: lines })
  .readonly();
const statusSchemas = verbs.status.normal.options;
const contractStatus = statusSchemas[0]
  .unwrap()
  .pick({
    kind: true,
    id: true,
    phase: true,
    worktree: true,
    worktreeState: true,
    target: true,
    delivered: true,
    debt: true,
  })
  .extend({ gates: gateMap, details: lines })
  .readonly();
const akumaStatus = statusSchemas[1]
  .unwrap()
  .pick({ kind: true, id: true, life: true, cwd: true, contract: true, turn: true })
  .extend({ answer: z.string().exactOptional(), details: lines })
  .readonly();

/** Model routing answers retain native judgments in compact form. */
export const modelOutputSchemas = {
  bind: bindSchema,
  verify: verifySchema,
  spawn: verbs.spawn.normal.unwrap().omit({ answerState: true, answer: true, completedAt: true }).readonly(),
  fork: verbs.fork.normal,
  ask: verbs.ask.normal.unwrap().extend({ answer: z.unknown().exactOptional() }).readonly(),
  wait: waitSchema
    .pick({ kind: true })
    .extend({ members: z.array(z.union([waitContract, waitAkuma])) })
    .readonly(),
  status: z.union([contractStatus, akumaStatus]),
  "debt.add": verbs["debt.add"].normal,
} as const;

const formatGates = (gates: readonly { gate: string; current: string }[] | undefined) =>
  gates === undefined ? undefined : Object.fromEntries(gates.map(({ gate, current }) => [gate, current]));
const presentLines = (details: string[]) => (details.length ? { details } : {});
const field = (name: string, value: string | number | null | undefined) =>
  value === undefined ? [] : [`${name}: ${value}`];
const snapshotLines = (snapshots: z.output<typeof verbs.bind.normal>["recoverySnapshots"]) =>
  snapshots?.map(
    ({ contractId, snapshot }) => `recovery snapshot${contractId === undefined ? "" : ` ${contractId}`}: ${snapshot}`,
  );

function formatBind(input: z.output<typeof verbs.bind.normal>) {
  const { overlaps, recoverySnapshots, ...rest } = input;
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
    ...(recoverySnapshots === undefined ? {} : { recoverySnapshots: snapshotLines(recoverySnapshots) }),
  };
}

function formatVerify(input: z.output<typeof verbs.verify.normal>) {
  const { kind, contractId, snapshot, verdict, checks, placement, continuation, recoverySnapshots, warnings } = input;
  const details: string[] = [];
  if (placement !== undefined) {
    details.push(...field("target", placement.target));
    if (placement.placed)
      details.push(
        ...field("after", placement.after),
        ...field("before", placement.before),
        ...field("diff", placement.diff),
      );
    else {
      details.push(
        ...field("reason", placement.reason),
        ...field("expected", placement.expected),
        ...field("observed", placement.observed),
      );
      for (const item of placement.unmet ?? [])
        details.push(
          `${item.gate} (${item.requirement}): ${item.state}${item.staleReason === undefined ? "" : ` - ${item.staleReason}`}${item.summary === undefined ? "" : ` - ${item.summary}`}`,
        );
      for (const item of placement.blockedBy ?? []) details.push(`blocked by ${item.contractId}: ${item.state}`);
    }
  }
  for (const id of continuation?.claimed ?? []) details.push(`claimed: ${id}`);
  for (const stop of continuation?.stopped ?? [])
    details.push(
      `stopped ${stop.contractId}: ${stop.reason}${stop.diagnostic === undefined ? "" : ` - ${stop.diagnostic}`}`,
    );
  details.push(
    ...(snapshotLines(recoverySnapshots) ?? []),
    ...(warnings?.map((warning) => `warning: ${warning}`) ?? []),
  );
  return {
    kind,
    contractId,
    snapshot,
    verdict,
    ...(placement === undefined ? {} : { placed: placement.placed }),
    checks: checks.map(
      (check) =>
        `#${check.index} (${check.requirement}): ${check.status} (${check.admission})${check.retainedPath === undefined ? "" : ` - retained: ${check.retainedPath}`}${check.summary === undefined ? "" : ` - ${check.summary}`}`,
    ),
    ...presentLines(details),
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
          ...field("previous change", reason.previousChange),
          ...field("current change", reason.currentChange),
          ...field("previous snapshot", reason.previousSnapshot),
          ...field("current snapshot", reason.currentSnapshot),
        ]),
  ];
  return `${gate}${index === undefined ? "" : ` #${index}`} (${requirement}): ${current.kind}${facts.length ? ` - ${facts.join("; ")}` : ""}`;
}
function formatContractStatus(input: ContractStatus) {
  const { kind, id, phase, worktree, worktreeState, target, delivered, gates, debt } = input;
  const details = [
    ...field("title", input.title),
    ...field("target behind", input.targetBehind),
    ...field("target head", input.targetHead),
    ...field("expected target head", input.expectedTargetHead),
    ...field("integration", input.integration),
    ...(input.conflicts === undefined
      ? []
      : input.conflicts.length === 0
        ? ["conflicts: none (merge in progress)"]
        : input.conflicts.map((path) => `conflict: ${path}`)),
    ...(input.gateDetails?.map(formatGateDetail) ?? []),
    ...(input.blockedBy?.map((item) => `blocked by ${item.contractId}: ${item.state}`) ?? []),
    ...(input.akumas?.map(
      (item) => `akuma ${item.id}${item.aliases === undefined ? "" : ` (${item.aliases.join(", ")})`}`,
    ) ?? []),
    ...field("abandon note", input.abandonNote),
    ...(input.warnings?.map((warning) => `warning: ${warning}`) ?? []),
  ];
  return {
    kind,
    id,
    phase,
    worktreeState,
    ...(worktree === undefined ? {} : { worktree }),
    ...(target === undefined ? {} : { target }),
    ...(delivered === undefined ? {} : { delivered }),
    ...(gates === undefined ? {} : { gates: formatGates(gates) }),
    ...(debt === undefined ? {} : { debt }),
    ...presentLines(details),
  };
}
function formatAkumaStatus(input: AkumaStatus) {
  const { kind, id, life, cwd, contract, turn, outcome, awaiting } = input;
  const details = [
    ...field("provider", input.provider),
    ...field("model", input.model),
    ...(input.pending === undefined ? [] : [`pending: ${input.pending.length}`]),
    ...(awaiting === undefined
      ? []
      : awaiting.requests.map(
          (request) =>
            `permission #${awaiting.id} [${request.id}]${request.tool === undefined ? "" : ` ${request.tool}`}: ${request.action}${request.resources.length ? ` (${request.resources.join(", ")})` : ""}${awaiting.clipped ? " - clipped" : ""}`,
        )),
    ...field("activity", input.activity),
    ...field("activity id", input.activityId),
    ...field("last activity at", input.lastActivityAt),
    ...(outcome === undefined
      ? []
      : [
          `outcome ${outcome.turn}: ${outcome.state} at ${outcome.at}${"reason" in outcome ? ` - ${outcome.reason}` : ""}`,
        ]),
    ...(input.recent?.map((item) => `#${item.id}: ${item.text}`) ?? []),
    ...(input.warnings?.map((warning) => `warning: ${warning}`) ?? []),
  ];
  return {
    kind,
    id,
    life,
    cwd,
    ...(contract === undefined ? {} : { contract }),
    ...(turn === undefined ? {} : { turn }),
    ...(outcome !== undefined && "answer" in outcome ? { answer: outcome.answer } : {}),
    ...presentLines(details),
  };
}
function waitDetails(member: Exclude<VerbOutput<"wait">["members"][number], { contract: string }>) {
  const details: string[] = [];
  if ("last" in member && member.last !== undefined) {
    const last = member.last;
    details.push(
      `last ${last.turn} (${last.state}) at ${last.at}${"answer" in last ? `: ${last.answer}` : ""}${"reason" in last ? ` - ${last.reason}` : ""}`,
    );
  }
  if ("events" in member && member.events !== undefined) {
    const events = member.events;
    details.push(
      ...(Array.isArray(events)
        ? events.map((event) => `#${event.id}: ${event.text}`)
        : [`unavailable: ${(events as { reason: string }).reason}`]),
    );
  }
  return presentLines(details);
}
function formatWait(input: VerbOutput<"wait">) {
  return {
    kind: input.kind,
    members: input.members.map((member) => {
      if ("contract" in member) {
        const { contract, state, phase, gates } = member;
        return {
          contract,
          state,
          ...(phase === undefined ? {} : { phase }),
          ...(gates === undefined ? {} : { gates: formatGates(gates) }),
        };
      }
      const { akuma, state } = member;
      return {
        akuma,
        state,
        ...("life" in member && member.life !== undefined ? { life: member.life } : {}),
        ...("turn" in member && member.turn !== undefined ? { turn: member.turn } : {}),
        ...("answer" in member && member.answer !== undefined ? { answer: member.answer } : {}),
        ...("reason" in member && member.reason !== undefined ? { reason: member.reason } : {}),
        ...("pending" in member && member.pending !== undefined ? { pending: member.pending } : {}),
        ...(member.report === undefined ? {} : { report: `${member.report.report}: ${member.report.text}` }),
        ...waitDetails(member),
      };
    }),
  };
}

export function projectModelOutput(name: keyof typeof modelOutputSchemas, value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const kind = "kind" in value ? value.kind : undefined;
  if ((name === "bind" || name === "verify") && kind !== "accepted") return value;
  if (name === "status" && kind !== "contract" && kind !== "akuma") return value;
  switch (name) {
    case "bind":
      return formatBind(value as z.output<typeof verbs.bind.normal>);
    case "verify":
      return formatVerify(value as z.output<typeof verbs.verify.normal>);
    case "spawn": {
      const {
        answerState: _answerState,
        answer: _answer,
        completedAt: _completedAt,
        ...rest
      } = value as z.output<typeof verbs.spawn.normal>;
      return rest;
    }
    case "wait":
      return formatWait(value as VerbOutput<"wait">);
    case "status":
      return kind === "contract"
        ? formatContractStatus(value as ContractStatus)
        : formatAkumaStatus(value as AkumaStatus);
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
) {
  const isError = verbDispositionIsError(disposition);
  const value =
    completion.kind === "returned"
      ? completion.value
      : name === "spawn" && exceptionalSpawn?.kind === "failed"
        ? exceptionalSpawn
        : undefined;
  return value !== undefined && hasOutputSchema(name) && (!isError || name === "spawn")
    ? { isError: false, structuredContent: JSON.parse(JSON.stringify(projectModelOutput(name, value))) }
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
