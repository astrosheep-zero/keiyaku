# Automation With The Akuma API

Use this guide when a JavaScript program should coordinate agents instead of manual CLI calls: tournaments,
pairwise comparisons, adversarial claim checking, or custom experiment loops. Write a small `.mjs` script when
intermediate answers belong in variables and control flow (branching, filtering, bounded concurrency, stopping
conditions) rather than in the flagship's conversation context.

## Shapes Worth Encoding

- **Tournament:** candidates from distinct directions, anonymized pairwise judges, then a round targeting the
  weaknesses the judges discovered.
- **Qualitative ranking:** agents as pairwise comparators while code keeps buckets or brackets, repeating disputed
  comparisons.
- **Claim or doc verification:** extract checkable claims, fan out verification against sources, and send only
  `supported` verdicts to fresh skeptics.
- **Rare failure diagnosis:** competing hypotheses from logs and code, distinguishing experiments proposed by
  agents, elimination from actual results.
- **Untrusted triage:** readers of untrusted text (bounded evidence) separated from actors with mutation authority.

Blind and adversarial checks get their own `Akuma`s (distinct `akumaName`s or `@alias`es) so a judge never grades
its own earlier work.

## Public Entry

```js
import { Akumas, World } from "@astrosheep/keiyaku";

const root = await World.at(process.cwd());
const akumas = Akumas.of(root);

// Spawn confirms birth and initial submission, not the first Turn outcome.
const spawned = await akumas.spawn({
  akumaName: process.env.AKUMA_NAME ?? "worker",
  cwd: process.cwd(),
  prompt: "Read-only: does src/index.ts export World? Answer in one line.",
});
if (spawned.kind !== "spawned") throw new Error("spawn failed: " + JSON.stringify(spawned));

// Reconnect to the same AkumaId instead of birthing another worker.
const worker = akumas.akuma(spawned.akumaId);

// Bounded settlement observation; the deadline never stops the worker.
const settled = await worker.wait({ timeoutMs: 60_000 });
console.log(spawned.akumaId, settled.reason, settled.status.state);

// One bounded follow-up Turn.
const reply = await worker.tell("Now check whether Repo is exported.", { wait: true, timeoutMs: 60_000 });
if (reply.kind === "told" && reply.outcome?.state === "done") console.log(reply.outcome.answer);
```

## Rules

- **Separate creation from observation:** use `spawn` for birth and optional submission, then `wait` for
  settlement. To observe the exact text outcome of a specific input, use `tell` with `wait: true` and check
  for `kind: "told"` with `outcome.state: "done"` before reading its answer.
- **`wait` bounds observation only:** `{ reason, status }` with reason `completed` or `deadline` and a status state
  of `done`, `failed`, `canceled`, `running`, `waiting`, or `idle`.
- **Persist `AkumaId`s and stage results in your own file if the script must survive restarts:**
  `akumas.akuma(savedId)` reconnects to prior state (`status()`, `history()`) instead of rerunning completed turns.
- **Separate `Akumas` run in parallel;** one worker serializes its own Turns.
- **Worktree isolation:** `akumas.spawn` creates no `Contract` worktree; give parallel writers non-overlapping
  paths or dedicated worktrees.
