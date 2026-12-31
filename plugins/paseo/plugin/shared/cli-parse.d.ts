type CliCommand =
  | { command: "install"; output: "text" | "json" }
  | {
      name: string;
      input: Record<string, unknown>;
      output: "text" | "json";
      acquire?: {
        markdown?: true;
        summary?: true;
        prompt?: { kind: "argument"; value: string } | { kind: "stdin" };
        body?: true;
        edits?: true;
      };
    };

export type ParsedInvocation =
  | { command: CliCommand; cwd?: string; repo?: string }
  | { help: unknown }
  | { version: true };

export function parseArgv(argv: readonly string[]): ParsedInvocation;

export function assertExplicitRepoUse(command: CliCommand, repo: string | undefined): void;
