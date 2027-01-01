import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { DetachedProcessExit, RunLogReference } from "./types.js";

export async function readRunLogTail(reference: RunLogReference): Promise<string | undefined> {
  try {
    const start = Math.max(reference.from, reference.to - 4096);
    const size = reference.to - start;
    const log = await open(reference.path, "r");
    let text: string;
    try {
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await log.read(buffer, 0, size, start);
      if (bytesRead !== size) return undefined;
      text = buffer.toString("utf8");
    } finally {
      await log.close();
    }
    if (start > reference.from) {
      const newline = text.indexOf("\n");
      if (newline < 0) return undefined;
      text = text.slice(newline + 1);
    }
    text = text
      .replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])/gu, "")
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "");
    const lines = text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .slice(-10);
    return lines.length ? lines.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

function detachedExitStatus(code: number | null, signal: NodeJS.Signals | null): string {
  return code === null ? `signal ${signal ?? "unknown"}` : `exit ${code}`;
}

export async function detachedExitEvidence(
  path: string,
  from: number,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<DetachedProcessExit> {
  try {
    const log = await open(path, constants.O_WRONLY | constants.O_APPEND);
    let result: DetachedProcessExit;
    try {
      result = await retainDetachedExitEvidence(log, path, from, code, signal);
    } catch (error) {
      await log.close().catch(() => undefined);
      throw error;
    }
    await log.close();
    return result;
  } catch (error) {
    throw new Error(
      `pre-admission ${detachedExitStatus(code, signal)}: run-log evidence unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function retainDetachedExitEvidence(
  log: FileHandle,
  path: string,
  from: number,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<DetachedProcessExit> {
  const status = detachedExitStatus(code, signal);
  const marker = Buffer.from(`[child ${status}]\n`);
  const before = await log.stat();
  if (before.size < from) throw new Error("run log shrank before exit evidence was retained");
  let written = 0;
  while (written < marker.byteLength) {
    const write = await log.write(marker, written, marker.byteLength - written);
    if (write.bytesWritten === 0) throw new Error("run log exit marker write made no progress");
    written += write.bytesWritten;
  }
  const evidence = await log.stat();
  if (evidence.size < before.size + marker.byteLength)
    throw new Error("run log shrank before exit evidence was retained");
  const referenced = await open(path, "r");
  try {
    const current = await referenced.stat();
    if (current.dev !== evidence.dev || current.ino !== evidence.ino) {
      throw new Error("run log path changed before exit evidence was retained");
    }
    if (current.size < evidence.size) throw new Error("run log path size changed before exit evidence was retained");
  } finally {
    await referenced.close();
  }
  return { code, signal, log: { path, from, to: before.size } };
}
