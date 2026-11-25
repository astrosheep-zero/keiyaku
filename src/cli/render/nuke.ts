import type { NukeResult } from "../../index.js";
import { renderStructuredRefusal } from "./refusal.js";

export function renderNukeText(result: NukeResult, input: Readonly<{ confirm?: string }> = {}): string {
  if (result.kind === "refused") {
    return renderStructuredRefusal(
      "nuke",
      input.confirm === undefined ? "confirmation required" : "confirmation mismatch",
      [
        `world  ${result.world}`,
        ...(input.confirm === undefined ? [] : [`confirmation  ${input.confirm}`]),
        `option  keiyaku nuke --confirm '${result.world.replaceAll("'", "'\"'\"'")}'`,
      ],
    );
  }
  return [
    `${result.kind === "reset" ? "✓ nuke" : result.retryable ? "? nuke retry" : "! nuke failed"}${input.confirm === undefined ? "" : `  ${input.confirm}`}`,
    ...(["refs", "worktrees", "debts", "akumas"] as const).flatMap((key) =>
      result[key] === undefined ? [] : [`  ${key} removed  ${result[key]}`],
    ),
    ...(result.kind === "failed" ? result.errors.map((error) => `  error  ${error}`) : []),
    ...(result.warnings ?? []).map((warning) => `  warning  ${warning}`),
  ].join("\n");
}
