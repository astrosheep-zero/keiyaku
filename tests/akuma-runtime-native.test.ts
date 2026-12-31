import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { DriveInput, ProviderAttempt, Session } from "../src/akuma/provider.js";
import { createClaudeProvider } from "../src/akuma/providers/claude/index.js";
import { akumaExecutionEnvironment } from "../src/akuma/providers/execution-environment.js";
import { createOpencodeProvider } from "../src/akuma/providers/opencode-sdk/index.js";
import { KeiyakuError } from "../src/errors.js";
import { akumaCallerFromEnvironment } from "../src/library/keiyaku-identity.js";
import { opencodeFixture } from "./support/opencode-v2.js";
import { temporaryDirectory } from "./support/process.js";

const SOURCE = "<keiyaku>\nsource identity\n</keiyaku>";
const CHILD = "<keiyaku>\nchild identity\n</keiyaku>";
const CLEAR = "Any inherited Keiyaku execution context is inactive for this execution.";

function claudeFixture() {
  const options: Options[] = [];
  const prompts: SDKUserMessage[] = [];
  const provider = createClaudeProvider(async () => ({
    async forkSession() {
      return { sessionId: "child-session" };
    },
    query(input) {
      options.push(input.options!);
      return (async function* () {
        const prompt = input.prompt as AsyncIterable<SDKUserMessage>;
        const iterator = prompt[Symbol.asyncIterator]();
        const first = await iterator.next();
        assert.equal(first.done, false);
        prompts.push(first.value!);
        void iterator.next();
        yield { type: "system", subtype: "init", session_id: "native-session" } as SDKMessage;
        yield {
          type: "result", subtype: "success", session_id: "native-session", result: "done",
        } as SDKMessage;
      })() as Query;
    },
  }));
  return { provider, options, prompts };
}

async function finish(attempt: ProviderAttempt<Session>): Promise<void> {
  const session = await attempt.result;
  assert.equal((await session.completion).kind, "answered");
  await attempt.closed;
}

test("Claude native system options replace runtime identity across start, fork resume, and bare resume", async () => {
  for (const mode of ["append", "replace"] as const) {
    const fake = claudeFixture();
    const personality = Object.freeze({ systemPrompt: "Keep the personality.", systemPromptMode: mode });
    const input: DriveInput & { session: { kind: "fresh" } } = {
      launchTells: [{ id: "launch", text: "work" }], cwd: "/tmp", options: personality,
      signal: new AbortController().signal,
      session: { kind: "fresh" }, runtimeInstructions: SOURCE,
    };
    await finish(fake.provider.start(input));
    const fork = fake.provider.fork!({ session: { sessionId: "source-session" }, at: "answer", cwd: "/tmp" });
    const child = await fork.result;
    await fork.closed;
    const resumed = { ...input, session: { kind: "resume" as const, coordinate: child.session } };
    await finish(fake.provider.resume!({ ...resumed, runtimeInstructions: CHILD }));
    await finish(fake.provider.resume!({ ...resumed, runtimeInstructions: CLEAR }));

    const expected = (runtime?: string) => {
      const text = [personality.systemPrompt, ...(runtime === undefined ? [] : [runtime])].join("\n\n");
      return mode === "replace" ? text : { type: "preset", preset: "claude_code", append: text };
    };
    assert.deepEqual(fake.options.map((options) => options.systemPrompt), [expected(SOURCE), expected(CHILD), expected(CLEAR)]);
    assert.equal(fake.options[1]!.resume, "child-session");
    assert.deepEqual(fake.prompts.map((prompt) => prompt.message.content), ["work", "work", "work"]);
    assert.deepEqual(personality, { systemPrompt: "Keep the personality.", systemPromptMode: mode });
  }
});

test("Claude runtime-only bare fork supersedes inherited context without replacing the native preset", async () => {
  const fake = claudeFixture();
  const input: DriveInput & { session: { kind: "fresh" } } = {
    launchTells: [{ id: "launch", text: "work" }], cwd: "/tmp", options: {},
    signal: new AbortController().signal,
    session: { kind: "fresh" }, runtimeInstructions: SOURCE,
  };
  await finish(fake.provider.start(input));
  await finish(fake.provider.resume!({
    ...input,
    runtimeInstructions: CLEAR,
    session: { kind: "resume", coordinate: { sessionId: "child-session" } },
  }));
  assert.deepEqual(fake.options.map((options) => options.systemPrompt), [
    { type: "preset", preset: "claude_code", append: SOURCE },
    { type: "preset", preset: "claude_code", append: CLEAR },
  ]);
});

test("OpenCode runtime entry supersedes identity and bare removes only that entry on native resume", async (t) => {
  const native = opencodeFixture(t);
  const provider = createOpencodeProvider(undefined, native.open);
  const personality = { systemPrompt: "Keep the personality.", systemPromptMode: "append" as const };
  const drive = async (attempt: ReturnType<typeof provider.start>) => {
    await attempt.result;
    const nativeID = native.prompts.at(-1)!.body.id;
    native.admitted(nativeID);
    native.delivered(nativeID);
    native.step();
    native.complete();
    await finish(attempt);
    await native.retired();
  };
  await drive(
    provider.start({ ...native.input, options: personality, runtimeInstructions: "<keiyaku>source</keiyaku>" }),
  );
  await drive(
    provider.resume!({
      ...native.input,
      options: personality,
      runtimeInstructions: "<keiyaku>child</keiyaku>",
      session: { kind: "resume", coordinate: { sessionId: native.id } },
    }),
  );
  await drive(
    provider.resume!({
      ...native.input,
      options: personality,
      session: { kind: "resume", coordinate: { sessionId: native.id } },
    }),
  );
  const system = {
    method: "PUT",
    path: `${native.instructionsPath}/keiyaku.system`,
    body: { value: personality.systemPrompt },
  };
  const runtime = `${native.instructionsPath}/keiyaku.runtime`;
  assert.deepEqual(
    native.calls.filter((call) => call.path.startsWith(native.instructionsPath)),
    [
      system,
      { method: "PUT", path: runtime, body: { value: "<keiyaku>source</keiyaku>" } },
      system,
      { method: "PUT", path: runtime, body: { value: "<keiyaku>child</keiyaku>" } },
      system,
      { method: "DELETE", path: runtime },
    ],
  );
  assert.ok(
    native.prompts.every((prompt) => prompt.body.text === "launch"),
    "system context never becomes user text",
  );
});

test("CLI captures native host IDs in the existing external caller and ignores non-ID hints", async () => {
  for (const [integration, variable] of [
    ["codex", "CODEX_THREAD_ID"], ["pi", "PI_SESSION_ID"], ["claude", "CLAUDE_CODE_SESSION_ID"],
    ["antigravity", "ANTIGRAVITY_CONVERSATION_ID"],
  ]) {
    assert.deepEqual(await akumaCallerFromEnvironment({ [variable!]: "native-session",
      KEIYAKU_EXTERNAL_CALLER: "paseo:stale-parent" }),
    { kind: "external", integration, id: "native-session" });
  }
  assert.equal(await akumaCallerFromEnvironment({ CODEX_THREAD_ID: "", PI_SESSION_ID: "",
    CLAUDE_CODE_SESSION_ID: "", PI_SESSION_FILE: "/tmp/not-an-id", PASEO_AGENT_ID: "not-a-native-id" }), undefined);
  assert.deepEqual(await akumaCallerFromEnvironment({ KEIYAKU_EXTERNAL_CALLER: "paseo:legacy-parent" }),
    { kind: "external", integration: "paseo", id: "legacy-parent" });
  await assert.rejects(akumaCallerFromEnvironment({ PI_SESSION_ID: "\ninvalid" }), /Invalid Akuma caller/u);
});

test("complete Akuma parent wins; incomplete custody and ambiguous native hosts refuse", async (t) => {
  const world = join(temporaryDirectory(t, "native-caller-"), "world");
  mkdirSync(world);
  const hosts = { CODEX_THREAD_ID: "codex", PI_SESSION_ID: "pi", CLAUDE_CODE_SESSION_ID: "claude", ANTIGRAVITY_CONVERSATION_ID: "agy" };
  assert.deepEqual(await akumaCallerFromEnvironment({ ...hosts,
    KEIYAKU_ACTOR_ID: "aku/parent/1234abcd", KEIYAKU_ACTOR_WORLD: world }),
    { kind: "akuma", akumaId: "aku/parent/1234abcd", world: realpathSync(world) });
  await assert.rejects(akumaCallerFromEnvironment({ ...hosts, KEIYAKU_ACTOR_ID: "aku/parent/1234abcd" }),
    /requires both/u);
  await assert.rejects(akumaCallerFromEnvironment(hosts), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.category, "invalid-input");
    assert.equal(
      error.message,
      "Ambiguous native host caller: CODEX_THREAD_ID, PI_SESSION_ID, CLAUDE_CODE_SESSION_ID, ANTIGRAVITY_CONVERSATION_ID",
    );
    return true;
  });
  await assert.rejects(akumaCallerFromEnvironment({ CODEX_THREAD_ID: "codex", PI_SESSION_ID: "pi",
    CLAUDE_CODE_SESSION_ID: "", KEIYAKU_EXTERNAL_CALLER: "paseo:legacy" }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.category, "invalid-input");
    assert.equal(error.message, "Ambiguous native host caller: CODEX_THREAD_ID, PI_SESSION_ID");
    return true;
  });
});

test("existing execution boundary prevents inherited host identity from attributing the next Akuma", async () => {
  const inherited = { CODEX_THREAD_ID: "codex-parent", PI_SESSION_ID: "pi-parent",
    ANTIGRAVITY_CONVERSATION_ID: "agy-parent", KEIYAKU_ANTIGRAVITY_MCP_CONTEXT: "1",
    CLAUDE_CODE_SESSION_ID: "claude-parent", KEIYAKU_EXTERNAL_CALLER: "paseo:old-parent", KEEP: "yes" };
  const cleaned = akumaExecutionEnvironment(inherited);
  assert.deepEqual(cleaned, { KEEP: "yes" });
  assert.equal(await akumaCallerFromEnvironment(cleaned), undefined);
  assert.deepEqual(await akumaCallerFromEnvironment({ ...cleaned, PI_SESSION_ID: "child-session" }),
    { kind: "external", integration: "pi", id: "child-session" });
});
