import { CliUsageError, parseArgv, renderHelp } from "./parse.js";
import { renderUsageMessage } from "./usage.js";
import { cliExitCode } from "./streams.js";
import { installedPackageVersion } from "./version.js";

function handleBrokenPipe(stream: NodeJS.WriteStream): void {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(cliExitCode("accepted"));
    throw error;
  });
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  handleBrokenPipe(process.stdout);
  handleBrokenPipe(process.stderr);
  let parsed: ReturnType<typeof parseArgv>;
  try {
    parsed = parseArgv(argv);
    if ("help" in parsed) {
      const help = renderHelp(parsed.help);
      process.stdout.write(help.endsWith("\n") ? help : `${help}\n`);
      return cliExitCode("accepted");
    }
    if ("version" in parsed) {
      process.stdout.write(`${await installedPackageVersion()}\n`);
      return cliExitCode("accepted");
    }
  } catch (error) {
    const endOptions = argv.indexOf("--");
    if (argv.slice(0, endOptions < 0 ? argv.length : endOptions).includes("--json")) {
      const { failureReceipt } = await import("../library/outcome.js");
      process.stdout.write(`${JSON.stringify(failureReceipt(error))}\n`);
      return cliExitCode(error instanceof CliUsageError ? "usage" : "failed");
    }
    const diagnostic =
      error instanceof CliUsageError
        ? renderUsageMessage(error.diagnostic, error.guide)
        : error instanceof Error
          ? error.message
          : String(error);
    process.stderr.write(diagnostic.endsWith("\n") ? diagnostic : `${diagnostic}\n`);
    return cliExitCode(error instanceof CliUsageError ? "usage" : "failed");
  }
  return await (await import("./runtime.js")).runCliCommand(parsed);
}
