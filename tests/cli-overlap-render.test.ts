import assert from "node:assert/strict";
import test from "node:test";
import { contractId } from "../src/core/facts/types.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { acceptedReceipt } from "./support/cli-fixtures.js";
import type { RegionOverlap } from "../src/library/region.js";
import { Keis, Repo } from "../src/index.js";
import { repositoryWithMain } from "./support/library-verbs.js";

const contract = contractId("kei/overlap-render-owner-5062");
const related = contractId("kei/overlap-render-peer-31ce");

async function render(overlaps: readonly RegionOverlap[], columns = 100): Promise<string> {
  const kei = Keis.of(await Repo.at(repositoryWithMain().path)).kei(contract);
  return renderVerb("bind", { terms: "" }, {
    kind: "returned",
    value: acceptedReceipt("bind", {
      contractId: contract,
      kei,
      target: "refs/heads/main",
      ...(overlaps.length === 0 ? {} : { overlaps }),
    }),
  }, { columns, color: false });
}

test("overlap receipt deduplicates identical declarations in native Contract order", async () => {
  assert.equal(await render([
    { contractId: related, patterns: [
      { mine: "src/cli/parse.ts", theirs: "src/cli/parse.ts" },
      { mine: "src/cli/parse.ts", theirs: "src/cli/parse.ts" },
      { mine: "src/cli/usage.ts", theirs: "src/cli/usage.ts" },
    ] },
    { contractId: contractId("kei/overlap-render-second"), patterns: [{ mine: "tests/**", theirs: "tests/**" }] },
  ]), [
    `✓ bound  ${contract} -> main`,
    `  overlap  ${related} · src/cli/parse.ts`,
    `  overlap  ${related} · src/cli/usage.ts`,
    "  overlap  kei/overlap-render-second · tests/**",
  ].join("\n"));
});

test("overlap receipt distinguishes known absence from unavailable observation", async () => {
  assert.doesNotMatch(await render([]), /\n  overlap  /u);
  const unavailable = renderVerb("amend", { selector: contract }, { kind: "returned", value: acceptedReceipt("amend", {
    contractId: contract, warnings: ["Region overlap unavailable: region observation failed"],
  }) }, { columns: 100, color: false });
  assert.match(unavailable, /warning\n  Region overlap unavailable: region observation failed/u);
});
