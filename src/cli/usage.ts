import { KeiyakuError } from "../errors.js";

export type CliUsageGuide = Readonly<{
  scope: string;
  accepts: string;
  help: string;
  given?: string;
  hideDiagnostic?: boolean;
}>;

export const ROOT_USAGE_GUIDE: CliUsageGuide = {
  scope: "keiyaku",
  accepts: "keiyaku <command> [options]",
  help: "keiyaku --help",
};

export const DEBT_FAMILY_USAGE_GUIDE: CliUsageGuide = {
  scope: "keiyaku debt",
  accepts: "keiyaku debt <command> ...",
  help: "keiyaku debt --help",
};

function usageForms(commandPath: string, usage: string): string {
  return (
    usage
      .split("\n")
      .map((line) => {
        if (line.startsWith("keiyaku ")) return line;
        return line.startsWith(commandPath) ? `keiyaku ${line}` : line.trimStart();
      })
      .join("\n") + `\ncommon options: ${usage.includes("[--json]") ? "" : "[--json] "}[-C <path> | --cwd <path>]`
  );
}

export function commandGuide(commandPath: string, usage: string): CliUsageGuide {
  return {
    scope: `keiyaku ${commandPath}`,
    accepts: usageForms(commandPath, usage),
    help: `keiyaku ${commandPath} --help`,
  };
}

export function unknownCommandGuide(guide: CliUsageGuide, given: string): CliUsageGuide {
  return {
    ...guide,
    ...(given.length > 0 ? { given } : {}),
    hideDiagnostic: true,
  };
}

export function renderUsageMessage(
  diagnostic: string,
  guide?: CliUsageGuide,
  kind: "usage" | "selector" = "usage",
): string {
  if (guide === undefined) {
    return `× ${kind}\n  reason  ${diagnostic}`;
  }
  const lines = [`× ${kind}  ${guide.scope}`];
  if (!guide.hideDiagnostic && diagnostic.length > 0) {
    lines.push(`  reason  ${diagnostic}`);
  }
  if (guide.given !== undefined) {
    lines.push(`  given  ${guide.given}`);
  }
  lines.push(...usageAcceptanceLines(guide));
  return lines.join("\n");
}

/** The acceptance grammar tail shared by usage and substantive refusals. */
export function usageAcceptanceLines(guide: CliUsageGuide): readonly string[] {
  const accepts = guide.accepts.split("\n");
  return [
    `  accepts  ${accepts[0]!}`,
    ...accepts.slice(1).map((part) => `           ${part}`),
    `  help  ${guide.help}`,
  ];
}

export class CliUsageError extends KeiyakuError {
  constructor(
    readonly diagnostic: string,
    readonly guide?: CliUsageGuide,
  ) {
    super("invalid-input", diagnostic, { code: "usage" });
    this.name = "CliUsageError";
  }
}

export function isBlankInput(value: string): boolean {
  return value.trim().length === 0;
}

export type LeafHelp = Readonly<{ usage: string; purpose: string; details?: string }>;

export function renderLeafHelp(path: string, { usage, purpose, details }: LeafHelp): string {
  const lines = usageForms(path, usage).split("\n");
  const forms = lines.map((line, index) => `${index === 0 ? "usage  " : "      "}${line}`);
  return [purpose, forms.join("\n"), details].filter((part) => part !== undefined).join("\n\n");
}
