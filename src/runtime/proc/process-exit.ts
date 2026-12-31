import { open, type FileHandle } from "node:fs/promises";
import type { DetachedProcessExit } from "./types.js";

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
    const log = await open(path, "r+");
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
  let position = before.size;
  while (written < marker.byteLength) {
    const write = await log.write(marker, written, marker.byteLength - written, position);
    if (write.bytesWritten === 0) throw new Error("run log exit marker write made no progress");
    written += write.bytesWritten;
    position += write.bytesWritten;
  }
  const evidence = await log.stat();
  if (evidence.size < from) throw new Error("run log shrank before exit evidence was retained");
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
  return { code, signal, log: { path, from, to: evidence.size } };
}
