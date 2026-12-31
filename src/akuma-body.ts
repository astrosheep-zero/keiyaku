import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { driveAkumaBody } from "./akuma/body.js";
import { bodyLaunchSchema } from "./akuma/body-launch.js";
import { LEASH_HELD_EXIT } from "./akuma/detached-body.js";
import { bodyExecutionContext } from "./body-host.js";

async function runBodyEntrypoint(): Promise<void> {
  const encoded = process.argv[2];
  if (encoded === undefined) throw new TypeError("Akuma body launch payload is missing");
  const launch = bodyLaunchSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
  const context = await bodyExecutionContext(launch);
  const result = await driveAkumaBody(launch, undefined, context);
  if (result === "held") process.exitCode = LEASH_HELD_EXIT;
  if (result === "hung") process.exitCode = 1;
}

/** Only the spawned entrypoint launches a Body; importing this module composes commands without side effects. */
function invokedAsBodyEntrypoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === resolve(fileURLToPath(import.meta.url));
}

if (invokedAsBodyEntrypoint()) await runBodyEntrypoint();
