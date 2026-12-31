import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { akumaWithLauncher, type Akuma } from "../../src/akuma/akuma-instance.js";
import type { BodyLauncher } from "../../src/akuma/body-launch.js";
import { driveAkumaBody } from "../../src/akuma/body.js";
import { allocateAkumaDirectory } from "../../src/akuma/identity.js";
import {
  createProviderAttempt,
  type AgentEvent,
  type DriveInput,
  type ProviderAdapter,
  type Session,
  type TurnResult,
} from "../../src/akuma/provider.js";
import { World, type WorldRoot } from "../../src/world.js";
import { bornDirectAkuma, noBodyLaunch } from "./akuma-fixtures.js";
import { deferred } from "./process.js";

export function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

export function agentEvents(...events: readonly AgentEvent[]): AsyncIterable<AgentEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
  };
}

/**
 * One provider attempt whose custody closure, abort, and completion stay under
 * the caller's control. Both Body and Turn-wait tests drive this same fixture.
 */
export function controlledAttempt(
  options: Readonly<{
    fence?: string;
    events?: AsyncIterable<AgentEvent>;
    closure?: Promise<void>;
    onAbort?: () => void;
    onForceDispose?: () => void;
    session?: Pick<Partial<Session>, "receipts" | "tell">;
  }> = {},
) {
  const completion = deferred<TurnResult>();
  const aborted = deferred<void>();
  const retired = deferred<void>();
  const drive = (input: DriveInput) =>
    createProviderAttempt(input.signal, async (custody) => {
      custody.own({
        closed: options.closure ?? retired.promise,
        abort: async () => {
          aborted.resolve();
          options.onAbort?.();
          retired.resolve();
        },
        forceDispose: async () => {
          options.onForceDispose?.();
          retired.resolve();
        },
      });
      return {
        admission: { fence: options.fence ?? "controlled" },
        events: options.events ?? agentEvents(),
        completion: completion.promise,
        ...(options.session ?? {}),
      };
    });
  return {
    adapter: { ...fixtureAdapter(drive), resume: drive },
    completion,
    aborted,
    retired,
  };
}

export function answering(answer: string): ProviderAdapter {
  const drive = (input: DriveInput) =>
    createProviderAttempt(input.signal, async (custody) => {
      custody.own({ closed: Promise.resolve(), forceDispose: async () => {} });
      return {
        admission: { fence: "tell-answer" },
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: "session" as const, coordinate: { sessionId: "tell-session" } };
          },
        },
        completion: Promise.resolve({ kind: "answered" as const, answer, historyId: "tell-history" }),
      };
    });
  return { ...fixtureAdapter(drive), resume: drive };
}

export async function settleFixtureBodies(bodies: readonly Promise<unknown>[]): Promise<void> {
  await Promise.all(bodies.map((body) => body.catch(() => undefined)));
}

type Fixture = Readonly<{ adapter: ProviderAdapter; now: string }>;

export function fixtureLauncher(bodies: Promise<unknown>[], fixtures: ReadonlyMap<string, Fixture>): BodyLauncher {
  return async (launch) => {
    const fixture = fixtures.get(launch.paths.directory);
    if (fixture === undefined) throw new Error(`missing fixture adapter for ${launch.paths.directory}`);
    return runFixtureBody(launch, fixture, bodies);
  };
}

export function fixtureHost(t: TestContext, adapter: ProviderAdapter, now: string) {
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const spawn: BodyLauncher = async (launch) => runFixtureBody(launch, { adapter, now }, bodies);
  return { spawn, bodies };
}

function runFixtureBody(launch: Parameters<BodyLauncher>[0], fixture: Fixture, bodies: Promise<unknown>[]) {
  // This test host queues behind short observation custody instead of refusing a busy seat.
  const body = driveAkumaBody({ ...launch, refuseIfHeld: false }, fixture.adapter, { now: () => fixture.now });
  bodies.push(body);
  return {
    completed: body.then(
      (result) => ({ diagnostic: "fixture Body completed", held: result === "held" }),
      (error: unknown) => ({ diagnostic: error instanceof Error ? error.message : String(error) }),
    ),
    async cancel() {},
    release() {},
  };
}

export async function bornWorld(root: string, suffix: string, spawn: BodyLauncher = noBodyLaunch): Promise<{
  world: WorldRoot;
  allocated: Awaited<ReturnType<typeof allocateAkumaDirectory>>;
  akuma: Akuma;
}> {
  const world = await World.at(root);
  mkdirSync(join(root, ".keiyaku"), { recursive: true });
  writeFileSync(
    join(root, ".keiyaku", "settings.json"),
    JSON.stringify({ plugins: { square: { package: "@astrosheep/square/keiyaku", enabled: false } } }),
  );
  const { leash, soul: _soul, ...allocated } = await bornDirectAkuma({
    root: world, akumaName: "claude", draw: suffix, createdAt: "2026-08-10T00:00:00.000Z",
    provider: { name: "claude", kind: "claude-agent-sdk" },
  });
  leash.release();
  return { world, allocated, akuma: akumaWithLauncher(world, allocated.id, spawn) };
}

/** Add option admission to a native provider start. */
export function fixtureAdapter(start: ProviderAdapter["start"]): ProviderAdapter {
  return { admitOptions: (options) => ({ kind: "admitted", options }), start };
}
