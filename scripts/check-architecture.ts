import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const FORBIDDEN_LAYERS = new Map([
  [
    "core",
    "git protocol akuma debt kanshi library cli mcp pi plugin settlement verification dispatch document attribution alias",
  ],
  ["debt", "git protocol akuma kanshi library cli mcp pi settlement dispatch attribution alias"],
  ["attribution", "git protocol debt kanshi library cli mcp pi settlement dispatch alias"],
  ["git", "protocol akuma debt kanshi library cli mcp pi settlement dispatch attribution alias"],
  ["protocol", "akuma debt kanshi library cli mcp pi settlement dispatch attribution alias"],
  ["akuma", "protocol debt kanshi library cli mcp pi settlement dispatch"],
  ["kanshi", "cli mcp pi"],
  ["library", "cli mcp pi"],
]);
const NON_PROVIDER_LAYERS = new Set("cli mcp pi library git protocol debt kanshi core".split(" "));
const PROVIDER_SDK =
  /^(?:@anthropic-ai\/claude-agent-sdk|@agentclientprotocol\/sdk|@opencode\/(?:client|schema)|@getpaseo\/(?:client|protocol))(?:\/|$)/u;
const CORE_CAPABILITY = /^(?:node:)?(?:fs|child_process|sqlite)(?:\/|$)/u;

const RETIRED_MODEL_NAMES = ["Commit" + "Oid", "Patch" + "Id", "ful" + "filled"];
const retiredModelName = new RegExp(`\\b(?:${RETIRED_MODEL_NAMES.join("|")})\\b`, "g");

function diagnostic(file: string, source: string, offset: number, rule: string, detail: string): string {
  const before = source.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - before.lastIndexOf("\n");
  return `${file}:${line}:${column} [architecture/${rule}] ${detail}`;
}

function forbiddenCapability(layer: string, specifier: string): boolean {
  return (
    (layer === "core" && CORE_CAPABILITY.test(specifier)) ||
    (NON_PROVIDER_LAYERS.has(layer) && PROVIDER_SDK.test(specifier))
  );
}

function forbiddenImports(file: string, source: string): string[] {
  const paseo = file.startsWith("plugins/paseo/plugin/");
  if (!paseo && !(file.startsWith("src/") && file.endsWith(".ts"))) return [];
  const layer = file.split("/")[1] ?? "";
  const forbidden = FORBIDDEN_LAYERS.get(layer)?.split(" ") ?? [];
  if (!paseo && !NON_PROVIDER_LAYERS.has(layer) && forbidden.length === 0) return [];

  const violations: string[] = [];
  for (const { fileName, pos } of ts.preProcessFile(source, true, true).importedFiles) {
    if (forbiddenCapability(layer, fileName)) {
      violations.push(diagnostic(file, source, pos, "capability-import", `forbidden import: ${fileName}`));
    }
    if (!fileName.startsWith("./") && !fileName.startsWith("../")) continue;
    const target = path.posix.join(path.posix.dirname(file), fileName);
    const [directory, targetLayer] = target.split("/");
    if (directory === "src" && (paseo || (targetLayer !== undefined && forbidden.includes(targetLayer)))) {
      violations.push(diagnostic(file, source, pos, "dependency-direction", `forbidden import: ${target}`));
    }
  }
  return violations;
}

export function runArchitectureCheck(root: string): number {
  const files = globSync(["{src,scripts}/**/*.{cjs,cts,js,mjs,mts,ts,tsx}", "plugins/paseo/plugin/**/*.{ts,tsx}"], {
    cwd: root,
  }).sort();
  if (files.length === 0) {
    console.error(`architecture: no source files found under ${root}`);
    return 1;
  }
  const diagnostics = files.flatMap((entry) => {
    const file = entry.split(path.sep).join("/");
    const source = readFileSync(path.join(root, entry), "utf8");
    const violations = forbiddenImports(file, source);
    if (!file.startsWith("plugins/")) {
      for (const match of source.matchAll(retiredModelName)) {
        violations.push(diagnostic(file, source, match.index, "retired-model-name", `removed model name: ${match[0]}`));
      }
    }
    return violations;
  });
  if (diagnostics.length === 0) {
    console.log(`architecture: ok (${files.length} files)`);
    return 0;
  }
  console.error("architecture: failed");
  for (const violation of diagnostics) console.error(violation);
  return 1;
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) {
  process.exitCode = runArchitectureCheck(path.resolve(process.argv[2] ?? process.cwd()));
}
