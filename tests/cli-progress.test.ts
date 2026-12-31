import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { ExecutionObservation } from "../src/index.js";
import { StatusLine } from "../src/cli/render/status-line.js";
import { contractId, snapshotId } from "../src/core/facts/types.js";
import { createExecutionProgressRenderer } from "../src/cli/render/execution-progress.js";
import { writeExecutionProgress } from "../src/cli/runtime.js";

const contract = contractId("kei/progress");
const snapshot = snapshotId("snapshot");
const check = { cwd: "/scratch", snapshot, index: 1, total: 1, requirement: "check-one" };
const interval = 1 as unknown as ReturnType<typeof setInterval>;

class CapturedStream extends Writable {
  readonly chunks: string[] = [];
  constructor(readonly isTTY: boolean) {
    super();
  }
  _write(chunk: Uint8Array, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.from(chunk).toString("utf8"));
    callback();
  }
  get text(): string {
    return this.chunks.join("");
  }
}

function writtenFrames(text: string): string[] {
  return Array.from(text.matchAll(/\r\x1b\[2K((?:\x1b\[\d+G[ -~])+)/gu), ([, frame]) =>
    Array.from(frame!.matchAll(/\x1b\[\d+G([ -~])/gu), ([, cell]) => cell).reverse().join(""),
  );
}

type Verification = Extract<ExecutionObservation, { kind: "verification" }>["observation"];
function verification(observation: Verification): ExecutionObservation {
  return { kind: "verification", contractId: contract, snapshot, observation };
}
function phase(
  state: "started" | "finished",
  name: "setup" | "declaration" | "cleanup",
  fields: Partial<{ name: string; elapsedMs: number; outcome: string }> = {},
): ExecutionObservation {
  return verification({ ...check, kind: "phase", phase: name, state, ...fields });
}
function output(text: string, stream: "stdout" | "stderr" = "stdout"): ExecutionObservation {
  return verification({ ...check, kind: "output", phase: "declaration", stream, text });
}

test("completed phases retain native check, hook, timing and failure facts", async () => {
  const stream = new CapturedStream(false);
  const renderer = createExecutionProgressRenderer({ stream });
  renderer.observe(phase("started", "setup", { name: "install dependencies" }));
  renderer.observe(phase("finished", "setup", { name: "install dependencies", elapsedMs: 42_000, outcome: "exit 7" }));
  renderer.observe(phase("finished", "declaration", { elapsedMs: 1_000, outcome: "exit 0" }));
  renderer.observe(phase("finished", "cleanup"));
  await renderer.finish();
  assert.equal(
    stream.text,
    [
      "\u00d7 setup \u00b7 check 1/1 \u00b7 install dependencies \u00b7 42s \u00b7 exit 7",
      "\u2713 declaration 1/1 \u00b7 1s",
      "? cleanup \u00b7 check 1/1",
    ].join("\n") + "\n",
  );
});

test("phase blocks and hook names remain terminal-safe factual output", async () => {
  const stream = new CapturedStream(false);
  const renderer = createExecutionProgressRenderer({ stream });
  renderer.observe(output("error\u001b[2K", "stderr"));
  renderer.observe(output("first line\nsecond line"));
  renderer.observe(phase("finished", "cleanup", { name: "hook\u001b[2K", outcome: "exit 7\r" }));
  await renderer.finish();
  assert.match(stream.text, /^stdout\n  first line\n  second line\nstderr\n/u);
  assert.doesNotMatch(stream.text, /[\u001b\r]/u);
  assert.match(stream.text, /cleanup \u00b7 check 1\/1 \u00b7 hook/u);
});

test("TTY ticks the observed phase, resets its clock and erases without a summary", async () => {
  const stream = new CapturedStream(true);
  let now = 0;
  let tick: (() => void) | undefined;
  let cancelled = 0;
  const renderer = createExecutionProgressRenderer({
    stream, now: () => now,
    schedule: (next) => { tick = next; return interval; },
    cancel: () => { cancelled++; },
  });
  renderer.observe(phase("started", "setup"));
  await setImmediate();
  now = 42_000;
  tick?.();
  renderer.observe(phase("started", "declaration"));
  renderer.observe(output("failure", "stderr"));
  renderer.observe(output("partial"));
  await setImmediate();
  assert.doesNotMatch(stream.text, /stdout|stderr|partial|failure/u);
  assert.deepEqual(writtenFrames(stream.text), ["verify 0s setup", "verify 42s setup", "verify 0s declaration"]);
  renderer.observe(output(" line\n"));
  renderer.observe(phase("finished", "declaration", { outcome: "exit 0" }));
  await renderer.finish();
  const closed = stream.text;
  tick?.();
  await renderer.finish();
  assert.equal(stream.text, closed);
  assert.equal(cancelled, 2);
  assert.match(closed, /\r\x1b\[2Kstdout\n  partial line\n\nstderr\n  failure\n\u2713 declaration 1\/1\n$/u);
});

test("UTF-8 buffering evicts whole code points and flushes the unfinished phase once", async () => {
  const stream = new CapturedStream(false);
  const renderer = createExecutionProgressRenderer({ stream });
  renderer.observe(phase("started", "declaration"));
  renderer.observe(output("\u754c".repeat(1_366)));
  renderer.observe(output("X"));
  renderer.observe(phase("finished", "declaration", { outcome: "exit 1" }));
  renderer.observe(phase("started", "cleanup"));
  renderer.observe(output(""));
  renderer.observe(output("unfinished", "stderr"));
  await renderer.finish();
  const closed = stream.text;
  await renderer.finish();
  assert.equal(stream.text, closed);
  assert.doesNotMatch(closed, /\x1b/u);
  const [declaration, cleanup] = closed.split(/\u00d7 declaration[^\n]*\n/u);
  assert.match(declaration!, /^stdout\n  \u2026 3 bytes omitted\n/u);
  assert.equal(declaration!.split("bytes omitted\n")[1]?.replace(/\s/gu, ""), "\u754c".repeat(1_365) + "X");
  assert.equal(cleanup, "stdout\n\nstderr\n  unfinished\n");
});

test("runtime progress awaits destination backpressure before completing", async () => {
  let release: (() => void) | undefined;
  const chunks: string[] = [];
  const stream = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) { chunks.push(String(chunk)); release = callback; } });
  const progress = await writeExecutionProgress(stream);
  progress.observe(output("held"));
  let finished = false;
  const completion = progress.finish().then(() => { finished = true; });
  await setImmediate();
  assert.equal(finished, false);
  assert.deepEqual(chunks, ["stdout\n  held\n"]);
  release?.();
  await completion;
  assert.equal(stream.listenerCount("error"), 0);
  assert.equal(stream.listenerCount("close"), 0);
});

test("destination failure releases the progress clock and listeners", async () => {
  const stream = new CapturedStream(true);
  let cancelled = 0;
  const renderer = createExecutionProgressRenderer({ stream, schedule: () => interval, cancel: () => { cancelled++; } });
  renderer.observe(phase("started", "declaration"));
  await setImmediate();
  stream.emit("error", new Error("destination failed"));
  await assert.rejects(renderer.finish(), /destination failed/u);
  assert.equal(cancelled, 1);
  assert.equal(stream.listenerCount("error"), 0);
  assert.equal(stream.listenerCount("close"), 0);
});

test("StatusLine erases once, retires its timer even on write failure, and cannot restart", () => {
  for (const throws of [false, true]) {
    const stream = new CapturedStream(true);
    let tick: (() => void) | undefined;
    let canceled = 0;
    let formats = 0;
    const status = new StatusLine(stream, {
      schedule: (callback) => { tick = callback; return interval; },
      cancel: () => { canceled += 1; },
    });
    status.show(() => { formats += 1; return "current"; });
    if (throws) stream.write = () => { throw new Error("terminal departed"); };
    if (throws) assert.throws(() => status.finish(), /terminal departed/u);
    else status.finish();
    status.finish("must not print");
    status.show(() => { formats += 1; return "must not restart"; });
    tick?.();
    assert.equal(canceled, 1);
    assert.equal(formats, 1);
    assert.doesNotMatch(stream.text, /must not/u);
  }
});
