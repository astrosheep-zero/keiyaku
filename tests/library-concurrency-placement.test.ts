import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import test from "node:test";
import { acquireSqliteTransactionLock } from "../src/coordination/sqlite-transaction-lock.js";
import type { ContractId, ContractTerms } from "../src/core/facts/types.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { privateStatePublicationSeatPath } from "../src/git/private-state-seat.js";
import { cachedRepositoryAt } from "./support/git.js";
import { bind, present, repositoryWithMain } from "./support/library-verbs.js";
import { deferred } from "./support/process.js";

const childScript = String.raw`
  import { amendOperation } from ${JSON.stringify(import.meta.resolve("../src/protocol/amend.js"))};
  import { withGitDecodeChannel } from ${JSON.stringify(import.meta.resolve("../src/git/read-observation.js"))};
  import { repositoryAt } from ${JSON.stringify(import.meta.resolve("../src/git/repository.js"))};
  import { privateStatePublicationSeatPath } from ${JSON.stringify(import.meta.resolve("../src/git/private-state-seat.js"))};
  import { tryAcquireSqliteTransactionLock } from ${JSON.stringify(import.meta.resolve("../src/coordination/sqlite-transaction-lock.js"))};
  import { prepareAmendDocument } from ${JSON.stringify(import.meta.resolve("../src/document/amend.js"))};
  import { decodeContractDocument } from ${JSON.stringify(import.meta.resolve("../src/document/decode.js"))};
  import { contractTerms, documentDerivation } from ${JSON.stringify(import.meta.resolve("../src/library/input.js"))};
  const [repository, contractId, sourceJson, old, replacement] = process.argv.slice(1);
  const source = JSON.parse(sourceJson);
  const scope = {
    ...(await repositoryAt(repository)),
    onPrivateStateSeatContention: () => console.log('contended'),
  };
  const probe = await tryAcquireSqliteTransactionLock({ path: privateStatePublicationSeatPath(scope), mode: 'immediate' });
  if (probe !== null) {
    probe.close();
    throw new Error('shared seat was not held');
  }
  const { document } = prepareAmendDocument([{ oldText: old, newText: replacement }])(decodeContractDocument(source.document.bytes));
  const terms = contractTerms(document, source.gates, source.after);
  console.log('ready:' + source.document.key);
  const outcome = await withGitDecodeChannel(scope, (channel) => amendOperation({
    scope, channel, contractId, source,
    deriveAmendment: () => ({ terms, verification: documentDerivation(document).verification }),
  }));
  console.log(outcome.kind === 'accepted' ? 'accepted' : outcome.kind === 'refused' ? outcome.refusal.kind : outcome.reason.kind);
`;

function crossProcessAmend(
  repository: string, id: ContractId, source: ContractTerms, old: string, replacement: string, signal: AbortSignal,
) {
  const loader = import.meta.url.endsWith(".js") ? [] : ["--import", import.meta.resolve("tsx")];
  const child = spawn(process.execPath, [
    ...loader, "--input-type=module", "-e", childScript, "--", repository, id, JSON.stringify(source), old, replacement,
  ], { signal, stdio: ["ignore", "pipe", "pipe"] });
  const contended = deferred<string>();
  const completed = deferred<string>();
  let diagnostic = "";
  let key = "";
  let verdict = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => { diagnostic += text; });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.startsWith("ready:")) key = line.slice("ready:".length);
    else if (line === "contended") contended.resolve(key);
    else verdict = line;
  });
  child.once("error", completed.reject);
  child.once("close", (code) => {
    if (code === 0) completed.resolve(verdict);
    else completed.reject(new Error(`cross-process amend exited ${code}: ${diagnostic}`));
  });
  return { contended: contended.promise, completed: completed.promise };
}

test("same-Contract cross-process amends refuse the retired source after a fresh attempt", async ({ signal }) => {
  const repository = repositoryWithMain();
  const contract = await bind(repository);
  const { id, terms } = present(await contract.state());
  const capability = await cachedRepositoryAt(repository.path);
  const held = await acquireSqliteTransactionLock({ path: privateStatePublicationSeatPath(capability), mode: "immediate" });
  const workers = [
    crossProcessAmend(repository.path, id, terms, "Exercise the public domain objects.", "first source terms", signal),
    crossProcessAmend(repository.path, id, terms, "Keep the CLI from owning a second lifecycle.", "second source terms", signal),
  ];
  const outcomes = Promise.all(workers.map(({ completed }) => completed));
  try {
    const sourceKeys = await Promise.all(workers.map(({ contended, completed }) => Promise.race([
      contended,
      completed.then(() => assert.fail("child completed without private-state seat contention")),
    ])));
    assert.deepEqual(sourceKeys, [terms.document.key, terms.document.key]);
  } finally {
    held.close();
    await outcomes.catch(() => undefined);
  }
  const [first, second] = await outcomes;
  assert.deepEqual([first, second].sort(), ["accepted", "terms-moved"]);
  const body = decodeContractDocument(present(await contract.state()).terms.document.bytes);
  assert.ok(body.intent.includes(first === "accepted" ? "first source terms" : "second source terms"));
});
