import { invocationTokens, parseInvocation } from "./parse.js";
import { renderHelp } from "./help.js";
import { CliUsageError, renderUsageMessage } from "./usage.js";
import { cliExitCode, writeJson, writeStderr, writeStdout } from "./streams.js";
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
  const tokens = invocationTokens(argv);
  let parsed: ReturnType<typeof parseInvocation>;
  try {
    parsed = parseInvocation(tokens);
    if ("help" in parsed) {
      writeStdout(renderHelp(parsed.help));
      return cliExitCode("accepted");
    }
    if ("version" in parsed) {
      writeStdout(await installedPackageVersion());
      return cliExitCode("accepted");
    }
  } catch (error) {
    const outcome = error instanceof CliUsageError ? "usage" : "failed";
    if (tokens.json) {
      const { failureReceipt } = await import("../library/outcome.js");
      writeJson(failureReceipt(error));
    } else {
      writeStderr(
        error instanceof CliUsageError
          ? renderUsageMessage(error.diagnostic, error.guide)
          : error instanceof Error
            ? error.message
            : String(error),
      );
    }
    return cliExitCode(outcome);
  }
  return await (await import("./runtime.js")).runCliCommand(parsed);
}
