import { join } from "node:path";
import type { z } from "zod";
import { createAkumaWaitObserver, isWaitAbort, startWaitClock, type waitReportSchema } from "../akuma/akuma-wait.js";
import { pathsForAkumaId, type AkumaId } from "../akuma/identity.js";
import type { AkumaWaitItem } from "../akuma/selection-observation.js";
import { createDirectoryWake, heartWatchFiles } from "../akuma/watch-poll.js";
import type { ContractId } from "../core/facts/types.js";
import { errorCategory, KeiyakuError } from "../errors.js";
import { GIT_REF } from "../git/repository.js";
import type { AkumaAlias } from "../identity/selector.js";
import { outcomePluginObserver, stderrPluginDiagnostic, withAkumaWaitDeferrals } from "../plugin/akuma-signals.js";
import type { ContractJournalSummary } from "../protocol/read/status.js";
import { World, type WorldRoot } from "../world.js";
import { readAkumaSet } from "./address.js";
import { createContractWaitObserver, type ContractWaitMember } from "./contract-wait.js";
import { scopeForRepo, type Repo } from "./repo.js";

type ContractMember = Partial<ContractJournalSummary> &
  Readonly<{
    contract: ContractId;
    state: "changed" | "accepted" | "abandoned" | "waiting" | "missing" | "unavailable";
  }>;
export type InvocationWaitMember =
  | ContractMember
  | (AkumaWaitItem & Readonly<{ report?: z.output<typeof waitReportSchema>; alias?: AkumaAlias }>);
export type InvocationWaitResult = Readonly<{
  kind: "wait";
  members: readonly InvocationWaitMember[];
  elapsedMs?: number;
}>;

export function waitDisposition({ members }: InvocationWaitResult) {
  if (members.some(({ state }) => state === "running" || state === "waiting")) return "incomplete";
  return members.some(
    ({ state }) => state === "failed" || state === "canceled" || state === "missing" || state === "unavailable",
  )
    ? "failed"
    : "accepted";
}

type Subject = Readonly<{ kind: "contract"; id: ContractId }> | Readonly<{ kind: "akuma"; id: AkumaId }>;

function freezeSubjects(selectors: readonly string[], expansions: readonly (readonly AkumaId[])[]) {
  let index = 0;
  const seen = new Set<string>();
  const aliases = new Map<AkumaId, AkumaAlias>();
  const subjects = selectors.flatMap((selector): Subject[] => {
    const selected: Subject[] = selector.startsWith("kei/")
      ? [{ kind: "contract", id: selector as ContractId }]
      : expansions[index++]!.map((id) => {
          if (selector.startsWith("@") && !aliases.has(id)) aliases.set(id, selector as AkumaAlias);
          return { kind: "akuma", id };
        });
    return selected.filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  });
  return { subjects, aliases };
}

type WaitInput = Readonly<{
  selectors: readonly string[];
  repo?: Repo;
  world?: WorldRoot;
  completion?: "any" | "all";
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

export async function waitInvocation(input: WaitInput): Promise<InvocationWaitResult> {
  const akumaSelectors = input.selectors.filter((selector) => !selector.startsWith("kei/"));
  const addressed =
    akumaSelectors.length === 0 ? undefined : await readAkumaSet(await World.prove(input.world!), akumaSelectors);
  input.signal?.throwIfAborted();
  return await observeSubjects(input, freezeSubjects(input.selectors, addressed?.selections ?? []), addressed);
}

function contractEvidence({ id, changed, terminal, presence, summary }: ContractWaitMember): ContractMember {
  const state =
    presence === "missing"
      ? "missing"
      : presence === "unknown"
        ? "unavailable"
        : terminal === "claimed"
          ? "accepted"
          : terminal === "abandoned"
            ? "abandoned"
            : changed
              ? "changed"
              : "waiting";
  return { contract: id, state, ...summary };
}

function rejectWaitFailures(
  reads: readonly PromiseSettledResult<void>[],
  caller?: AbortSignal,
  unavailable?: Iterable<unknown>,
): void {
  const failures = reads.flatMap((read) => (read.status === "rejected" ? [read.reason as unknown] : []));
  if (caller?.aborted) {
    failures.unshift(caller.reason);
    for (const cause of unavailable ?? []) if (!failures.includes(cause)) failures.push(cause);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const cause = failures[0];
    const message = failures.map((error) => (error instanceof Error ? error.message : String(error))).join("; ");
    throw new KeiyakuError(caller?.aborted ? "aborted" : errorCategory(cause), message, {
      cause: new AggregateError(failures, message, { cause }),
    });
  }
}

function collectWaitMembers(
  { subjects, aliases }: ReturnType<typeof freezeSubjects>,
  contracts: ReadonlyMap<ContractId, ContractMember>,
  akumas: ReturnType<typeof createAkumaWaitObserver> | undefined,
  expired: boolean,
  report: ReturnType<ReturnType<typeof createAkumaWaitObserver>["reported"]>,
): InvocationWaitMember[] {
  return subjects.map((subject) => {
    if (subject.kind === "contract") return contracts.get(subject.id)!;
    const member = akumas!.resultItem(subject.id, expired);
    const alias = aliases.get(subject.id);
    return {
      ...member,
      ...(alias === undefined ? {} : { alias }),
      ...(report?.id === subject.id ? { report: report.preview } : {}),
    };
  });
}

function waitWatchFiles(
  timeoutMs: number | undefined,
  scope: ReturnType<typeof scopeForRepo> | undefined,
  addressed: Awaited<ReturnType<typeof readAkumaSet>> | undefined,
): string[] {
  if (timeoutMs === 0) return [];
  return [
    ...(scope === undefined ? [] : [join(scope.commonDirectory, GIT_REF), join(scope.commonDirectory, "packed-refs")]),
    ...(addressed?.orderedIds.flatMap((id) => heartWatchFiles(pathsForAkumaId(addressed.path, id).heart)) ?? []),
  ];
}

async function observeSubjects(
  input: WaitInput,
  { subjects, aliases }: ReturnType<typeof freezeSubjects>,
  addressed: Awaited<ReturnType<typeof readAkumaSet>> | undefined,
): Promise<InvocationWaitResult> {
  const ids = subjects.flatMap((subject) => (subject.kind === "contract" ? [subject.id] : []));
  const scope = ids.length === 0 ? undefined : scopeForRepo(input.repo!);
  const journals = scope === undefined ? undefined : createContractWaitObserver(scope, ids);
  const akumas =
    addressed === undefined
      ? undefined
      : createAkumaWaitObserver(addressed.path, addressed.orderedIds, input.timeoutMs, true);
  const complete = () => {
    const contracts = new Set(journals?.satisfied());
    const ready = (subject: Subject) =>
      subject.kind === "contract" ? contracts.has(subject.id) : akumas!.satisfied(subject.id);
    return input.completion === "all" ? subjects.every(ready) : subjects.some(ready);
  };
  const missing = () =>
    journals?.reason("all") === "missing" ||
    [...(akumas?.items.values() ?? [])].some((member) => member.state === "missing");
  const clock = startWaitClock(input.timeoutMs, input.signal);
  const { signal, stop } = clock;
  const wake = createDirectoryWake(waitWatchFiles(input.timeoutMs, scope, addressed), signal);
  const observe = async (): Promise<InvocationWaitResult> => {
    do {
      const round = async (read: () => Promise<unknown>): Promise<void> => {
        try {
          clock.beforeRead();
          await read();
          if (input.timeoutMs !== 0 && (complete() || missing() || akumas?.reported() !== undefined)) stop.abort();
        } catch (error) {
          if (isWaitAbort(error, signal)) return;
          stop.abort();
          throw error;
        }
      };
      const reads = await Promise.allSettled([
        ...(journals === undefined ? [] : [round(() => journals.observe(signal))]),
        ...(akumas === undefined ? [] : [round(() => akumas.observe(signal, clock.beforeRead))]),
      ]);
      rejectWaitFailures(reads, input.signal, akumas?.unavailableCauses());
      if (input.timeoutMs === 0 || signal.aborted || clock.expired()) break;
      try {
        await wake.wait(500, clock.remaining());
      } catch (error) {
        if (!isWaitAbort(error, signal)) throw error;
        break;
      }
    } while (true);
    rejectWaitFailures([], input.signal, akumas?.unavailableCauses());
    const contracts = new Map(journals?.members().map((member) => [member.id, contractEvidence(member)]));
    const completed = complete();
    const report = completed ? undefined : akumas?.reported();
    const expired = !completed && report === undefined && !missing() && clock.expired();
    const members = collectWaitMembers({ subjects, aliases }, contracts, akumas, expired, report);
    return {
      kind: "wait",
      members,
      ...(input.timeoutMs === 0 ? {} : { elapsedMs: Math.floor(performance.now() - clock.startedAt) }),
    };
  };
  try {
    if (addressed === undefined) return await observe();
    const host = { world: addressed.path, reportDiagnostic: stderrPluginDiagnostic };
    const answer = await withAkumaWaitDeferrals(host, { akumaIds: addressed.orderedIds }, input.signal, observe);
    await akumas!.notify(outcomePluginObserver(host));
    return answer;
  } finally {
    wake.close();
    clock.close();
    akumas?.clear();
  }
}
