import assert from "node:assert/strict";
import test from "node:test";
import { Kei, Keis, Repo, type ContractWaitResult } from "../src/index.js";
import { withWaitDriver } from "./support/contract-wait.js";
import { withGitShim } from "./support/git.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";

async function fixture() {
  const repository = repositoryWithMain();
  const repo = await Repo.at(repository.path);
  const make = async (name: string) => {
    const bound = accepted(
      await Keis.of(repo).bind({
        terms: document().replace("# Library verbs", `# ${name}`),
        target: null,
        gates: ["reviewed"],
      }),
    );
    const handle = bound.kei;
    return { handle, id: present(await handle.state()).id };
  };
  return { repository, repo, first: await make("First wait subject"), second: await make("Second wait subject") };
}

let shared: Promise<Awaited<ReturnType<typeof fixture>>> | undefined;
const sharedFixture = () => (shared ??= fixture());

async function amend(handle: Kei, old: string, objective: string) {
  accepted(await handle.amend({ edits: [{ old, new: objective }] }));
}

test("Contract waits witness their own journal changes and preserve plural progress", async (t) => {
  const { repository, repo, first, second } = await sharedFixture();
  await withWaitDriver(t, repository.path, 10_000, async ({ gitPath, reads, reset, within, expire }) => {
    const observing = Keis.of(await Repo.at(repository.path, { gitPath }));
    reset();
    const pending = within(() => observing.wait({
      contracts: [first.id, second.id, first.id],
      completion: "all",
      timeoutMs: 10_000,
    }));
    await reads();
    await amend(first.handle, "Keep the CLI from owning a second lifecycle.", "First observed change.");
    reset();
    await reads(2);
    await amend(second.handle, "Keep the CLI from owning a second lifecycle.", "Second observed change.");
    const result = await pending;
    assert.equal(result.kind, "contract");
    assert.equal(result.reason, "changed");
    assert.deepEqual(result.contracts.map((item) => item.id), [first.id, second.id]);
    assert.ok(
      result.contracts.every(
        (item) => item.changed === true && item.presence === undefined && item.terminal === undefined,
      ),
    );

    reset();
    const controller = new AbortController();
    const waiting = within(() => observing.wait({
      contracts: [first.id, second.id],
      completion: "all",
      timeoutMs: 10_000,
      signal: controller.signal,
    }));
    let deadline: ContractWaitResult;
    try {
      await reads();
      await amend(first.handle, "First observed change.", "Another observed change.");
      reset();
      await reads(2);
      expire();
      deadline = await waiting;
    } finally {
      controller.abort();
      await waiting.catch(() => {});
    }
    assert.equal(deadline.reason, "deadline");
    assert.deepEqual(deadline.contracts.map((member) => member.changed === true), [true, false]);
    assert.deepEqual(JSON.parse(JSON.stringify(deadline)), deadline);
    assert.ok(deadline.contracts.every((member) => member.presence === undefined));
  });
  assert.equal((await first.handle.wait({ timeoutMs: 0 })).reason, "deadline");
  const missing = await Keis.of(repo).wait({ contracts: [first.id, "kei/not-present"], timeoutMs: 0 });
  assert.equal(missing.reason, "missing");
  assert.equal(missing.contracts[1]?.presence, "missing");
  accepted(await second.handle.abandon());
  const terminal = await second.handle.wait({ timeoutMs: 0 });
  assert.equal(terminal.reason, "terminal");
  assert.equal(terminal.contracts[0]?.id, second.id);
  assert.equal(terminal.contracts[0]?.terminal, "abandoned");
  assert.equal(terminal.contracts[0]?.summary?.phase, "abandoned");
});

test("initial reads honor deadlines and cancellation", async (t) => {
  const { repository, first, second } = await sharedFixture();
  await withGitShim(
    'if [ "$1 $2" = "cat-file --batch" ]; then exec sleep 30; fi\nexec "$KEIYAKU_REAL_GIT" "$@"',
    {},
    async (gitPath) => {
      const slow = await Repo.at(repository.path, { gitPath });
      const result = await Keis.of(slow).wait({ contracts: [first.id, second.id], timeoutMs: 150 });
      assert.equal(result.reason, "deadline");
      assert.deepEqual(result.contracts, [
        { id: first.id, presence: "unknown" },
        { id: second.id, presence: "unknown" },
      ]);
    },
  );
  await withWaitDriver(t, repository.path, 0, async ({ gitPath, reads }) => {
    const controller = new AbortController();
    const pending = Keis.of(await Repo.at(repository.path, { gitPath })).kei(first.id).wait({ signal: controller.signal });
    await reads();
    controller.abort();
    await assert.rejects(pending);
  });
});
