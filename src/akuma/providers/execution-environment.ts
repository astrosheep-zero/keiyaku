export type ExecutionCoordinate = Readonly<{
  akumaId: string;
  world: string;
  provider?: string;
  model?: string;
  effort?: string;
}>;

const PARENT_HARNESS_IDENTITY_KEYS = [
  "ANTIGRAVITY_CONVERSATION_ID",
  "KEIYAKU_ANTIGRAVITY_MCP_CONTEXT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDECODE",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PASEO_AGENT_ID",
  "SQUARE_PARTICIPANT_NAME",
  "KEIYAKU_INITIATOR",
  "KEIYAKU_EXTERNAL_CALLER",
  "KEIYAKU_CLAUDE_ACTOR_SESSION",
  "KEIYAKU_CALLER_PROVIDER",
  "KEIYAKU_CALLER_MODEL",
  "KEIYAKU_CALLER_EFFORT",
] as const;

type Environment = Readonly<Record<string, string | undefined>>;

export function akumaActorEnvironment(execution: ExecutionCoordinate) {
  return {
    KEIYAKU_ACTOR_ID: execution.akumaId,
    KEIYAKU_ACTOR_WORLD: execution.world,
    ...(execution.provider?.trim() ? { KEIYAKU_ACTOR_PROVIDER: execution.provider } : {}),
    ...(execution.model?.trim() ? { KEIYAKU_ACTOR_MODEL: execution.model } : {}),
    ...(execution.effort?.trim() ? { KEIYAKU_ACTOR_EFFORT: execution.effort } : {}),
  };
}

/** Construct the environment for one isolated Akuma execution or native child. */
export function akumaExecutionEnvironment(
  inherited: Environment,
  overrides: Environment = {},
  nativeIdentity: readonly (typeof PARENT_HARNESS_IDENTITY_KEYS)[number][] = [],
  execution?: ExecutionCoordinate,
): Record<string, string> {
  const preserved = Object.fromEntries(
    nativeIdentity.flatMap((key) => (inherited[key] === undefined ? [] : [[key, inherited[key]] as const])),
  );
  const {
    KEIYAKU_ACTOR_ID: _id,
    KEIYAKU_ACTOR_WORLD: _world,
    KEIYAKU_ACTOR_PROVIDER: _provider,
    KEIYAKU_ACTOR_MODEL: _model,
    KEIYAKU_ACTOR_EFFORT: _effort,
    ...base
  } = inherited;
  const environment = Object.fromEntries(
    Object.entries({ ...base, ...overrides }).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
  ) as Record<string, string>;
  for (const key of PARENT_HARNESS_IDENTITY_KEYS) delete environment[key];
  Object.assign(environment, preserved);
  if (execution !== undefined) Object.assign(environment, akumaActorEnvironment(execution));
  return environment;
}
