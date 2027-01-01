import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Keis, Repo, type Kei as KeiyakuHandle } from "../../src/index.js";
import type { KeiyakuRefusal } from "../../src/library/contract-outcomes.js";
import { decodeContractDocument } from "../../src/document/decode.js";
import { withGitDecodeChannel } from "../../src/git/read-observation.js";
import { contractTerms, documentDerivation } from "../../src/library/input.js";
import { bindOperation } from "../../src/protocol/bind.js";
import {
  appointedWorktreePath,
  cachedRepoAt,
  cachedRepositoryAt,
  commitCandidateFiles,
  makeGitRepository,
  protocolContractId,
  snapshotGitRepository,
  type TestGitRepository,
} from "./git.js";
import { contractMarkdown } from "./markdown.js";

export interface RepositoryWithMainOptions {
  readonly files?: Readonly<Record<string, string>>;
  readonly message?: string;
}

const templates = new Map<string, TestGitRepository>();

function fixtureKey(files: Readonly<Record<string, string>>, message: string): string {
  return JSON.stringify({
    files: Object.entries(files).sort(([left], [right]) => left.localeCompare(right)),
    message,
  });
}

function templateFor(files: Readonly<Record<string, string>>, message: string): TestGitRepository {
  const key = fixtureKey(files, message);
  const existing = templates.get(key);
  if (existing !== undefined) return existing;

  const repository = makeGitRepository();
  for (const [relativePath, contents] of Object.entries(files)) {
    const path = join(repository.path, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  if (Object.keys(files).length === 0) {
    repository.run(["commit", "--allow-empty", "--quiet", "-m", message]);
  } else {
    repository.run(["add", "--", ...Object.keys(files)]);
    repository.run(["commit", "--quiet", "-m", message]);
  }
  templates.set(key, repository);
  return repository;
}

export function repositoryWithMain(options: RepositoryWithMainOptions = {}): TestGitRepository {
  return snapshotGitRepository(templateFor(options.files ?? {}, options.message ?? "initial"));
}

/** Expected non-admission is returned data, never an exception adapter. */
export async function assertRefused(run: () => Promise<unknown>, expected: KeiyakuRefusal): Promise<void> {
  const result = await run();
  assert.ok(result !== null && typeof result === "object" && "kind" in result && result.kind === "refused");
  assert.ok("reason" in result);
  assert.deepEqual(result.reason, expected);
}

export function accepted<Outcome extends { readonly kind: string }>(
  outcome: Outcome,
): Extract<Outcome, { kind: "accepted" }> {
  assert.equal(outcome.kind, "accepted", JSON.stringify(outcome));
  return outcome as Extract<Outcome, { kind: "accepted" }>;
}

export function present<Value>(value: Value | null): Value {
  assert.notEqual(value, null);
  return value as Value;
}

export function document(verification?: string): string {
  return [
    "# Library verbs",
    "",
    "## Intent",
    "Exercise the public domain objects.",
    "Keep the CLI from owning a second lifecycle.",
    "",
    "## Design",
    "Call only the package-root API.",
    "",
    "## Region",
    "~~~",
    "src/**",
    "~~~",
    ...(verification === undefined ? [] : ["", "## Verification", "~~~bash timeout=5m", verification, "~~~"]),
    "",
  ].join("\n");
}

export async function bind(repository: TestGitRepository, verification?: string) {
  // These lifecycle fixtures exercise targetless Contracts on an attached HEAD.
  const result = await Keis.of(await Repo.at(repository.path)).bind({
    terms: document(verification),
    target: null,
    gates: verification === undefined ? ["reviewed"] : ["verified"],
  });
  return accepted(result).kei;
}

export function commitCandidate(repository: TestGitRepository, worktreePath = repository.path): void {
  commitCandidateFiles(repository, worktreePath);
}

export function bindProtocolFixture(
  scope: Parameters<typeof bindOperation>[0]["scope"],
  title: string,
  options: Pick<Partial<Parameters<typeof bindOperation>[0]>, "decorateOffer" | "targetSelection"> = {},
) {
  const decoded = decodeContractDocument(document().replace("# Library verbs", `# ${title}`));
  return withGitDecodeChannel(scope, (channel) => bindOperation({
    scope, channel, contractId: protocolContractId(title),
    terms: contractTerms(decoded, [], []),
    verification: documentDerivation(decoded).verification,
    targetSelection: { kind: "targetless" },
    ...options,
  }));
}

type AcceptedDelivery = Extract<Awaited<ReturnType<KeiyakuHandle["deliver"]>>, { kind: "accepted" }>;
export function acceptedDelivery(result: Awaited<ReturnType<KeiyakuHandle["deliver"]>>): AcceptedDelivery {
  return accepted(result);
}

export const TARGET_PLACEMENT_FILES = {
  "delivered.txt": "base\n",
  "local.txt": "base\n",
};

export function targetPlacementDocument(title = "Target checkout placement"): string {
  return contractMarkdown(title, {
    Intent: "Keep a checked-out target branch coherent with placement while preserving bytes.",
    Design: "Fence publication and Git-native follow.",
    Region: "~~~\ndelivered.txt\n~~~",
  });
}

export async function managedCandidate(repository: TestGitRepository, gates: readonly string[] = []) {
  const bound = await Keis.of(await cachedRepoAt(repository.path)).bind({
    terms: targetPlacementDocument(),
    target: "refs/heads/main",
    gates,
  });
  const contract = accepted(bound).kei;
  const state = present(await contract.state());
  const path = await appointedWorktreePath(await cachedRepositoryAt(repository.path), state.id);
  commitCandidateFiles(repository, path, { "delivered.txt": "candidate\n" });
  return { contract, id: state.id, path };
}

export function authoredContract(sections: Readonly<Record<string, string>> = {}): string {
  return contractMarkdown("Current", {
    Intent: "Lead prose.  \r\n\n> ## Quote decoy\n> quoted [link](target)\n\n- outer [link](target)\n  - inner **strong**\n  - ## List decoy\n\n### Detail\nBefore.\r\n",
    Design: "design",
    Region: "~~~\nsrc/**\n~~~",
    Notes: "first",
    ...sections,
  });
}
