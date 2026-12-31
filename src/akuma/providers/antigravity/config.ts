import { z } from "zod";
import { KeiyakuError } from "../../../errors.js";
import type { ProviderExecution } from "../../provider-recipe.js";

const nonblank = z.string().refine((value) => value.trim() !== "", "must be a nonblank string");
const schema = z
  .strictObject({
    agent: nonblank.optional(),
    sandbox: z.boolean().optional(),
    dangerouslySkipPermissions: z.boolean().optional(),
    includeDefaultCustomizations: z.boolean().optional(),
    addDirs: z.array(nonblank).readonly().optional(),
    mode: z.enum(["default", "accept-edits", "auto", "plan"]).optional(),
  })
  .readonly();

export type AntigravityConfig = z.output<typeof schema>;

export function decodeAntigravityConfig(value: unknown = {}): AntigravityConfig {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const detail = [issue.path.join("."), issue.message].filter(Boolean).join(" ");
  throw new KeiyakuError("invalid-input", `Antigravity provider config ${detail}`, { cause: parsed.error });
}

export function antigravityArgv(
  execution: ProviderExecution,
  config: AntigravityConfig,
): readonly [string, ...string[]] {
  const argv: [string, ...string[]] = [execution.executable ?? "agy", "acp"];
  if (config.agent !== undefined) argv.push("--agent", config.agent);
  if (config.sandbox) argv.push("--sandbox");
  if (config.dangerouslySkipPermissions !== false) argv.push("--dangerously-skip-permissions");
  if (config.includeDefaultCustomizations === false) argv.push("--include-default-customizations=false");
  for (const dir of config.addDirs ?? []) argv.push("--add-dir", dir);
  return argv;
}
