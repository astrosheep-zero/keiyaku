/*!
 * TypeScript adaptation of OpenAI Codex's codex-shell-command and ParsedCommand
 * (origin/main cfbdbdcc4a6308425c91e70d30fca332f1bdd530).
 * Copyright 2025 OpenAI. Licensed under Apache-2.0.
 * See src/shell-command/LICENSE in Keiyaku, or LICENSE alongside the source port.
 */
export { extractCommandInvocations, type ExtractedCommandInvocation, type ShellArg } from "./invocations.js";
export type { ParsedCommand } from "./recognizers.js";
export { shlexSplit, shlexJoin } from "./shlex.js";
export { extractBashCommand, extractPowershellCommand, extractShellCommand } from "./shells.js";
export {
  parseCommand,
  parseCommandSequence,
  parseShellScript,
  parseCommandString,
  extractCommandHeadline,
} from "./parse.js";
