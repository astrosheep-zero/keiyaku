import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { spawnOptionsFor } from "./launch.js";
import { createProcessLifecycle } from "./lifecycle.js";
import { terminateOwnedProcess } from "./run.js";

export type StdioProcessExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
export type StdioProcess = Readonly<{
  input: Writable;
  output: Readable;
  exited: Promise<StdioProcessExit>;
  endInputAndDrain(timeoutMs?: number): Promise<void>;
  close(force?: boolean): Promise<void>;
}>;

const DEFAULT_DRAIN_TIMEOUT_MS = 1_000;

function retireStream(stream: Readable | Writable): Promise<void> {
  if (stream.closed) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once("close", resolve);
    stream.destroy();
  });
}

export function spawnStdioProcess(
  input: Readonly<{
    argv: readonly [string, ...string[]];
    cwd: string;
    env?: NodeJS.ProcessEnv;
  }>,
): StdioProcess {
  const child = spawn(
    input.argv[0],
    input.argv.slice(1),
    spawnOptionsFor({ cwd: input.cwd, env: input.env ?? process.env }, ["pipe", "pipe", "pipe"]),
  );
  let stderr = "";
  let inputEnded = false;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-4_000);
  });
  const lifecycle = createProcessLifecycle(
    async (force) => {
      try {
        await terminateOwnedProcess(child, force);
        // Give ready pipe reads their turn before retiring streams that did not reach EOF.
        await nextTurn();
      } finally {
        await Promise.all([child.stdin, child.stdout, child.stderr].map(retireStream));
      }
    },
    () => child.unref(),
  );
  let failExit!: (error: unknown) => void;
  const exited = new Promise<StdioProcessExit>((resolve, reject) => {
    failExit = reject;
    const settle = (code: number | null, signal: NodeJS.Signals | null, error?: Error): void => {
      void lifecycle.terminate().then(() => resolve({ code, signal, stderr: error?.message ?? stderr.trim() }), reject);
    };
    // Descendants can hold pipes open past the leader's exit, so close is too late to start cleanup.
    child.once("exit", settle);
    child.once("error", (error) => settle(null, null, error));
  });
  void exited.catch(() => undefined);
  const endInput = (): void => {
    if (inputEnded) return;
    inputEnded = true;
    child.stdin.end();
  };
  const close = async (force = false): Promise<void> => {
    endInput();
    void lifecycle.terminate(force).catch(failExit);
    await exited;
  };
  const endInputAndDrain = async (timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS): Promise<void> => {
    endInput();
    const timedOut = await Promise.race([exited.then(() => false), delay(timeoutMs, true, { ref: false })]);
    if (timedOut) await close(true);
  };
  return { input: child.stdin, output: child.stdout, exited, endInputAndDrain, close };
}
