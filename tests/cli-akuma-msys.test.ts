import assert from "node:assert/strict";
import test from "node:test";
import { parseAkumaId, type AkumaId } from "../src/akuma/identity.js";
import type { SpawnResult } from "../src/library/akuma-creation.js";
import type { WorldRoot } from "../src/world.js";
import { renderCallText } from "../src/cli/render/akuma.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { contractId } from "../src/core/facts/types.js";

const world = "D:\\dev\\repo with $tag\\it's" as WorldRoot;
const akuma = "aku/worker/1234abcd" as AkumaId;
type Extra<T> = Omit<T, "akumaId" | "cwd">;
function spawned(
  extra: Extra<Omit<Extract<SpawnResult, { kind: "spawned" }>, "kind">> | Extra<Extract<SpawnResult, { kind: "failed" }>> = {},
): SpawnResult {
  return { kind: "spawned", akumaId: akuma, cwd: world, ...extra };
}

test("a contract-bound spawn receipt indents contract, invocation context, and alias displacement alike", () => {
  const previous = parseAkumaId("aku/worker/0000beef").id;
  const text = renderCallText(
    spawned({ alias: parseAkumaAlias("@sapling"), previousAkumaId: previous, contract: contractId("kei/tree-receipt") }),
    { showCwd: true },
  );
  assert.equal(
    text,
    [
      `✓ spawned ${akuma} (@sapling)`,
      "  kei/tree-receipt",
      `  ${world}`,
      `  alias moved · previous ${previous}`,
    ].join("\n"),
    "the alias stays on the subject line and no fact kind collapses into a tree",
  );
});

test("a detached call keeps its born child, execution directory, and native failure evidence", () => {
  const text = renderCallText(
    spawned({
      tellId: "tell/msys",
      undelivered: true,
      kind: "failed", errors: ["tell failed (infrastructure): window lost"],
    }),
    { showCwd: true },
  );
  assert.equal(
    text,
    [
      `! born (spawn failed) ${akuma}`,
      `  ${world}`,
      "  input undelivered",
      "  ! tell failed (infrastructure): window lost",
    ].join("\n"),
    "a failed Tell stage keeps the admitted child, its directory, undelivered status, and failure without internal UUIDs",
  );
});
