import { AKUMA_COMMAND_SPECS, type AkumaAction } from "./commands/akuma-grammar.js";
import { CONTRACT_COMMAND_SPECS, type ContractCommand } from "./commands/contract-grammar.js";
import { DEBT_COMMAND_SPECS, type DebtAction } from "./commands/debt-grammar.js";
import { INSTALL_USAGE } from "./commands/install-grammar.js";
import { WHOAMI, type CliHelpCoordinate } from "./parse.js";
import { commandGuide } from "./usage.js";

type HelpText = Readonly<{ purpose: string; details?: string }>;

const CONTRACT_HELP = {
  bind: {
    purpose: "Create a Contract from stdin Markdown or copy an existing Contract as a starting point.",
    details: [
      "--target names an existing local branch or a complete active kei/... identity.",
      "A Contract target composes child work into an active parent's appointed detached",
      "worktree (not its branch): a fresh child starts from the parent's committed HEAD",
      "(emitting a warning if the parent worktree has uncommitted changes) and lands",
      "back into that worktree before the parent settles. To name a branch beginning",
      "kei/, use refs/heads/kei/.... Omitting --target selects the invocation worktree's",
      "current branch, or no target on detached committed HEAD. --no-target explicitly",
      "selects no target and cannot be combined with --target. A fork inherits its",
      "source's exact start and target when neither flag is given, including worktree identity.",
      "",
      "--after <kei/...> orders placement among parallel independent peer Contracts:",
      "it creates the worktree immediately from --target without copying prerequisite code,",
      "and holds placement (auto-landing when ready) until every prerequisite is accepted.",
      "For work that should wait before binding, record a Debt with --needs instead.",
      "",
      "Gates are acceptance obligations checked at placement: reviewed awaits a",
      "satisfied review, verified awaits satisfied evidence for every Verification declaration.",
      "",
      "--gates <name,...> selects reviewed, verified, or named gate groups from Settings",
      "(keiyaku settings). A group expands into its gates; unknown names are rejected",
      "with the known names listed. Custom gates must be declared in a configured group.",
      "Duplicates are removed in first-seen order. Names match ^[a-z][a-z0-9-]{0,63}$.",
      "Omitting --gates selects gates.default, or reviewed when no default exists.",
      '--gates "" explicitly binds without gates; --gates reviewed needs no configuration.',
      "",
      "Binding appoints one managed worktree for the Contract and the receipt",
      "reports its path; the holder and delegates work there. When appointment",
      "lags, the Contract binds without a path and shows pending reconciliation",
      "until the worktree is realized.",
      "",
      "stdin is Contract Markdown:",
      "  # <title>",
      "  ## Context       optional read-only background: docs, files, commits, repro, or specs",
      "  ## Intent        supreme authority: problem/baseline, observable outcome, and boundaries",
      "  ## Design        settled approach, seams, and grounded constraints (who relies on them and why)",
      "  ## Region        narrowest justified intended writes for this approach, one pattern per line",
      "  ## Verification  optional executable checks and reference notes",
      "",
      "Region lists the narrowest writes this approach needs, not every file involved;",
      "avoid broad directories and redundant parent/child patterns. Put one repository-relative",
      "pattern per nonblank line: bare lines, list items, or fences (no info string, or",
      "txt) are combined. Globs support *, ?, whole-segment **, and trailing '/' (meaning 'path/**'); {}, [], and ! are refused.",
      "",
      "Only explicit verify runs Verification; gate selection controls recording and placement.",
      "Executable checks use closed bash, zsh, or pwsh fences, each with a required",
      "timeout=<integer><ms|s|m|h>; other Markdown in the section is reference notes.",
      "Put durable read-only references in ## Context rather than transient spawn prompts.",
      "Non-reserved ## extensions are retained subordinate to ## Intent; reserved names are refused.",
    ].join("\n"),
  },
  amend: {
    purpose: "Change a Contract's document, target, prerequisites, or acceptance gates.",
    details: [
      "Supply a nonblank --reason <text> for history and request at least one change.",
      "",
      "Document edits replace exact substrings in the persisted Contract document bytes,",
      "then revalidate the full document (including # Title, Intent, Design, Region, and Verification).",
      "The text to replace must be nonempty, match uniquely, and differ from its replacement.",
      "Inspect current persisted text with `keiyaku show <kei/...>` when needed.",
      "",
      "Pass repeatable --old <text> --new <text> pairs, or pass - to read a JSON array",
      'of {"oldText":"...","newText":"..."} objects from stdin (mutually exclusive with --old/--new).',
      "",
      "Gates are checked at integration: reviewed needs a satisfied review;",
      "verified needs satisfied evidence for every declaration. --gates <name,...> replaces them with",
      "reviewed, verified, or configured groups (see keiyaku settings).",
      'Omitting --gates keeps them; --gates "" clears them.',
      "",
      "--after replaces placement-order prerequisites without changing the worktree base;",
      "--clear-after clears them. Omission keeps current prerequisites.",
      "",
      "--target explicitly selects an existing local branch or active Contract destination;",
      "--no-target clears the target to targetless (mutually exclusive with --target).",
      "Omission keeps the current target, even after its Contract is accepted or abandoned.",
      "Self-targets and destination cycles refuse. Use refs/heads/kei/... for a branch named kei/....",
      "Retargeting requires fresh verify; unchanged candidate content keeps its review.",
    ].join("\n"),
  },
  deliver: {
    purpose: "Submit work for a Contract and integrate it when its requirements are met.",
    details: [
      "Delivery is judged against the whole Contract. It uses",
      "HEAD and consumes standing gate evidence. If prerequisites and every gate",
      "requirement pass, it integrates and accepts now; otherwise the candidate waits.",
      "Delivery never runs Verification or counts as a review.",
      "",
      "Repeating delivery with unchanged work resumes unfinished integration.",
      "By default, clean target movement reintegrates automatically (no manual rebase",
      "needed unless git.requireBranchesToBeUpToDate is enabled). On conflict, use",
      "--materialize-conflict --include-dirty to project the merge and preserve edits.",
      "Changed work replaces the candidate and invalidates earlier review.",
      "Identical content keeps review across rebase or target movement.",
      "",
      "Progress goes to stderr; stdout carries one final result. Ctrl-C requests a",
      "stop and waits for the final receipt; it does not roll back admitted work.",
      "Content identity is a content hash, not a commit: it survives rebase, and Git",
      "cannot look it up.",
      "",
      "  --include-dirty         Include all non-ignored changes, staged or not;",
      "                          capturing them leaves your branch and index unchanged.",
      "  --message               Set the delivery commit's subject.",
      "  --dry-run               Preview candidate, conflicts, standing evidence and",
      "                          target followability. No Verification, hooks or",
      "                          integration; refs, index and worktrees stay untouched.",
      "                          Real delivery checks again; preview promises no acceptance.",
      "  --materialize-conflict  Write the observed conflict as an uncommitted merge.",
      "                          With --include-dirty, preserve current changes first.",
      "  --overwrite             Bypass reuse of a pending candidate.",
      "",
      "--message, --materialize-conflict and --overwrite are refused with --dry-run.",
    ].join("\n"),
  },
  verify: {
    purpose: "Execute independent Verification checks.",
    details: [
      "Requires an active Contract and valid Verification declarations, regardless of gates.",
      "Omitted selection uses the exact appointed worktree's Contract context.",
      "--index selects one declaration by its current one-based position; it must be",
      "a positive safe integer written with digits only, with no leading zero.",
      "Omitting --index runs all declarations. An out-of-range index refuses before execution.",
      "",
      "Each selected declaration always executes in its own clean scratch, including",
      "when satisfied evidence already exists. Setup and cleanup run independently;",
      "checks cannot share scratch files. Normal failure or timeout reports an",
      "unsatisfied verdict and allows remaining checks to run. Operational stops",
      "and cancellation retain earlier admitted evidence without inventing a verdict.",
      "",
      "--include-dirty captures all non-ignored worktree changes without changing",
      "the real index or branch. Checks cover the exact prospective integration.",
      "Settings verification.mode accepts optimistic (default) or strict.",
      "Optimistic evidence follows unchanged candidate content across clean target movement;",
      "strict evidence requires the exact tested integration snapshot. Both require fresh",
      "verify after candidate content changes or explicit retargeting. Only verify reads this setting.",
      "With verified, each verdict is recorded and ordinary completion is requested.",
      "Without verified, results create no evidence, journal changes, or placement.",
      "Verify admits no delivery. Only a delivered candidate with all requirements met can integrate.",
      "The receipt names execution, verdict, recording or reuse, and stops.",
      "Progress goes to stderr; stdout carries one final result. Ctrl-C requests",
      "a stop and waits for the final receipt, preserving admitted evidence.",
    ].join("\n"),
  },
  review: {
    purpose: "Record whether a Contract cleanly satisfies its Intent and terms.",
    details: [
      "A review checks the whole Contract. After delivery it checks the candidate; before delivery it checks the current Contract and worktree, but cannot integrate.",
      "Identical candidate content keeps its review across rebase or clean target movement.",
      "--satisfied means the candidate cleanly achieves Intent and upholds grounded constraints and quality. It records the verdict and requests integration; if the candidate, prerequisites, and gates are ready, this invocation integrates and accepts the Contract. Otherwise the Contract stays active.",
      "--unsatisfied records what is missing and does not request integration.",
      "Review consumes standing gate evidence and never executes Verification.",
      "--summary gives the conclusion and evidence for --satisfied, or the specific blocker for --unsatisfied.",
      "Progress appears on stderr; stdout contains one final result.",
    ].join("\n"),
  },
  abandon: {
    purpose: "End work on a Contract without accepting it; optionally record why.",
  },
  show: {
    purpose: "Read one Contract's guidance or one Debt and its prerequisites.",
    details: [
      "Accepts a complete Contract identity or one complete Debt identity.",
      "Omitted selection resolves the current appointed Contract worktree.",
      "Akuma, category, glob, and plural selections are refused before reading.",
      "Debt reads use the invocation World and do not accept --repo.",
      "Text returns Contract guidance directly or renders the Debt owner's detail; --json serializes the same native value.",
    ].join("\n"),
  },
  kanshi: {
    purpose: "Show the World board.",
    details: "Read the composite World observation; --json retains its native section availability and current work.",
  },
  status: {
    purpose: "Show one Contract or Akuma.",
    details: [
      "Use kanshi for the World board.",
      "The selector accepts one complete Contract or Akuma identity, or a World-local Akuma @alias; omitted selection resolves the current appointed Contract worktree.",
      "Results keep the full canonical id.",
      "Plural selectors, categories, globs and --limit are refused before reading.",
      "Akuma entries show the directory each Akuma was started in.",
    ].join("\n"),
  },
  ls: {
    purpose: "List Contracts, Debts, Akuma instances, or spawnable Akuma names.",
    details: [
      "A selector is required; globs are not accepted.",
      "ls kei lists Contracts; ls debt lists Debts. Both default to active work.",
      "ls aku lists Akuma instances; ls aku/<name> narrows to one name. Both default to recent activity across all lifecycles, with running Akumas first.",
      "--active selects only active instances, --settled selects work at rest, and --all selects all lifecycles.",
      "Contracts are active while bound; accepted and abandoned Contracts are settled. Open Debts are active; done and dropped Debts are settled.",
      "Running and unborn Akumas are active; stranded, hung, and untidy are faults; asleep, killed, and stillborn are settled.",
      "--limit bounds the rows returned and accepts an integer from 1 to 500.",
      "--mine narrows the selected instance catalogue to the caller's World-local direct and transitive fleet. Descendant rows name their immediate calling Akuma.",
      "ls names lists spawnable Akuma names and does not accept --mine or lifecycle filters.",
      "--repo selects a repository for Contract lists and optional Akuma instance enrichment; Debts and Akuma names ignore it.",
    ].join("\n"),
  },
  reconcile: {
    purpose: "Repair Contract workspace effects or upgrade supported Akuma Hearts without adding history.",
    details: [
      "Select one Contract or Akuma (no globs). Omit the selector to reconcile the available Git repo and established invocation World.",
      "--retry-hooks reruns configured Contract setup commands even when a workspace already exists; otherwise setup runs when reconciliation creates it.",
      "--repo selects the Contract repo without changing the invocation World. Neither option applies to an addressed Akuma.",
    ].join("\n"),
  },
  nuke: {
    purpose: "Remove Keiyaku-owned data from this World.",
    details:
      "Stops Akumas and removes this World's Debts and Keiyaku-created worktrees and Git references. --confirm must exactly match this World's directory; source files are not deleted.",
  },
  settings: {
    purpose: "Show effective Settings (user + project, read-only).",
  },
  region: {
    purpose:
      "Show declared Contract write patterns — all, one Contract's, those overlapping given paths, or patterns shared across active Contracts.",
    details:
      "Check overlap before starting parallel work. Path patterns support *, ?, whole-segment **, and trailing '/' (no {}, [], or !). --shared groups patterns declared by multiple Contracts and intersecting patterns declared across Contracts; it cannot combine with a contract or --path.",
  },
} satisfies Record<ContractCommand, HelpText>;

const SET_DETAILS =
  "Globs contain * and use lowercase hex digits or * in the suffix. --repo requires at least one Contract (kei/...) selector.";

const AKUMA_HELP = {
  report: {
    purpose: "Report progress to the current surveillance audience and keep working.",
    details:
      "Give <text> as one argument, or - to read stdin. Works only from inside a running Akuma. It does not end your turn or replace your final answer.",
  },
  spawn: {
    purpose: "Spawn a new Akuma and subscribe to its notifications.",
    details: [
      "Use keiyaku ls names to list available Akuma names.",
      "Omit the prompt to birth without a Tell; otherwise give <prompt> as one argument, or use - to read stdin.",
      "--bare omits Keiyaku's runtime instruction section for this birth and its later execution; personality, tools, permissions, and report remain unchanged.",
      "Generic ACP needs --bare: it has no verified native runtime-instruction channel. Existing sessions without the section are not retrofitted; ordinary resume retains existing native instructions.",
      "Returns clean birth and, with a prompt, confirmed submission to its exact Turn. Does not wait for an answer.",
      "--contract records an association and defaults --workdir to that Contract's appointed worktree (pass --workdir explicitly to override). --repo requires --contract.",
      "--workdir selects where the Akuma works; relative paths resolve from the invocation directory selected by -C/--cwd, or the process cwd when omitted. Without --workdir, a --contract spawn uses the Contract's worktree and a contract-free spawn uses the invocation directory.",
      "--alias <name> gives the new Akuma the selector @name instead of aku/<id>; an existing @name is reassigned to this Akuma.",
    ].join("\n"),
  },
  wait: {
    purpose: "Wait for Contract changes, Akuma completion, or new Akuma progress reports.",
    details: [
      "Select Contracts and Akumas together or separately. Contract IDs wait for their next journal change or terminal state, not associated Akumas. One optional bound and any/all mode cover the whole selection.",
      "The default mode is any; --all waits for every selected member. Each Contract starts from its current journal head; already accepted or abandoned Contracts complete immediately.",
      SET_DETAILS,
      "Already completed Akumas count immediately. Omit --duration to wait without a time limit; --duration 0ms takes one initial snapshot. The bound never stops work.",
      "A new progress report can interrupt either mode without satisfying any member. The reporting member carries its report/<n> address; history reads the full report.",
      "With --json stdout carries the native result document.",
    ].join("\n"),
  },
  tell: {
    purpose: "Submit new orders and subscribe to future notifications, even after unsurveil.",
    details: [
      "Give <prompt> as one argument, or use - to read stdin.",
      "--interrupt admits the Tell and asks current work to yield; the Tell remains admitted even if yielding cannot be confirmed.",
      "Returns durable admission without waiting for provider submission. --wait observes this Tell's exact outcome up to the supplied bound; use wait for unbounded observation.",
    ].join("\n"),
  },
  history: {
    purpose: "Read an Akuma's answers and activity, or a Contract's history of changes and assigned work.",
    details: [
      "Omitting the selector resolves the current appointed Contract worktree.",
      "Passing a history ID (positionally or via --id) opens one Contract record by its decimal address (showing a diff for amends unless --full is set), or retained Akuma activity by a decimal address, turn/<number>, or report/<number>.",
      "--before <index> pages older entries before that sequence; --since <index> pages newer entries after it.",
      "--limit bounds each page (1..5000, default 12), taking the latest entries or the earliest newer ones with --since.",
      "Akuma pages count signals and summarize ordinary completed tools in gaps. Add --full to page all logical events, including those tools. Exact Akuma reads do not take --full.",
      "--answer returns the latest retained answered Turn, even after later failed or cancelled work; it is not a history page.",
      "Exact reads cannot be combined with paging. --repo selects the repository for Contract history.",
    ].join("\n"),
  },
  fork: {
    purpose: "Create a new Akuma from an answered turn and subscribe to it.",
    details: [
      "--at takes a retained answered turn id (turn/<n>); omit to fork from the latest retained answered turn. Fork also requires a retained provider fork point.",
      "--alias <name> gives the forked Akuma the selector @name (an existing @name is reassigned). Omit the prompt to fork idle, or give <prompt> / - to submit an initial Tell.",
      "A fork inherits bare; --bare additionally omits only the child's Keiyaku runtime instructions.",
    ].join("\n"),
  },
  surveil: {
    purpose: "Watch any born Akuma as the invoking delivery owner.",
    details:
      "Spawn, fork and tell subscribe you automatically across turns. Check status or kanshi; use unsurveil to unsubscribe.",
  },
  unsurveil: {
    purpose: "Unsubscribe from notifications until your next tell or surveil. Work continues.",
  },
  kill: {
    purpose: "Stop current work or close a lost local execution.",
    details:
      "Local closure after untidy or hung execution does not confirm provider shutdown. Hung custody still blocks wake. A glob returns each member's own evidence; use lowercase hex digits or * in the suffix.",
  },
} satisfies Record<AkumaAction, HelpText>;

const DEBT_HELP = {
  add: {
    purpose: "Create open work from flags or a Debt document on stdin.",
    details:
      "The stdin document is Markdown starting with '# <title>' or YAML front matter (title, priority, needs) followed by a body. --body - reads the body from stdin. --needs takes comma-separated Debt or Contract IDs.",
  },
  doctor: {
    purpose: "Check Debts for inconsistencies without changing them.",
  },
  update: {
    purpose: "Replace a Debt's fields, apply exact body edits, or change its disposition.",
    details: [
      "Omitted fields are preserved. --needs replaces prerequisites with comma-separated Debt or Contract IDs.",
      '--body "", --note "", and --needs "" clear their fields; --body - reads replacement text from stdin.',
      "For targeted body edits (mutually exclusive with --body), pass repeatable --old <text> --new <text> pairs,",
      'or pass - to read a JSON array of {"oldText":"...","newText":"..."} objects from stdin.',
    ].join("\n"),
  },
} satisfies Record<DebtAction, HelpText>;

const SETTINGS_HELP = {
  purpose: [
    "Show effective Settings (read-only), merged from:",
    "  user      ~/.keiyaku/settings.json",
    "  project   <WorldRoot>/.keiyaku/settings.json",
    "A project record wholly shadows the same-name user record. Edit the files",
    "directly; there is no write command.",
  ].join("\n"),
  details: [
    "Recognized settings:",
    "  gates                            named gate groups and gates.default for bind/amend --gates",
    "  verification.mode                optimistic (default, survives clean target moves) or strict (exact snapshot)",
    "  worktree                         create/destroy hooks run for Contract worktrees and verify scratch",
    "  git.requireBranchesToBeUpToDate  whether delivery and preview require an up-to-date target",
    "  providers                        Akuma providers and how each is run",
    "  plugins                          observer plugins (default: shipped Square notifier when omitted)",
    "",
    "Akuma definitions are Markdown files, one per name:",
    "  user      ~/.keiyaku/akumas/<name>.md",
    "  project   <WorldRoot>/.keiyaku/akumas/<name>.md",
    "Project wins. Frontmatter: provider, base, model, effort, network,",
    "systemPromptMode, description. The body is an optional system prompt.",
    "Provider setup: see README Configuration.",
  ].join("\n"),
};

const INSTALL_ROOT_PURPOSE = "Install the Keiyaku plugin into a supported coding harness.";
const WHOAMI_HELP = {
  purpose: "Observe self, current Turn initiator, and Akuma profile.",
  details:
    "Read-only. For an Akuma, who started its current turn is shown apart from who spawned it. Missing or unreadable facts stay explicit.",
};

function renderLeafHelp(path: string, usage: string, { purpose, details }: HelpText): string {
  const forms = commandGuide(path, usage)
    .accepts.split("\n")
    .map((line, index) => `${index === 0 ? "usage  " : "      "}${line}`);
  return [purpose, forms.join("\n"), details].filter((part) => part !== undefined).join("\n\n");
}

export function renderContractHelp(command: ContractCommand): string {
  return renderLeafHelp(
    command,
    CONTRACT_COMMAND_SPECS[command].usage,
    command === "settings" ? SETTINGS_HELP : CONTRACT_HELP[command],
  );
}

export function renderAkumaHelp(action: AkumaAction): string {
  return renderLeafHelp(action, AKUMA_COMMAND_SPECS[action].usage, AKUMA_HELP[action]);
}

export function renderDebtHelp(action?: DebtAction): string {
  if (action !== undefined)
    return renderLeafHelp(`debt ${action}`, DEBT_COMMAND_SPECS[action].usage, DEBT_HELP[action]);
  const nameWidth = Math.max(...Object.keys(DEBT_HELP).map((name) => name.length));
  return [
    "usage  keiyaku debt <command> ...",
    "      keiyaku debt <command> --help   shows that command's complete usage",
    "",
    ...Object.entries(DEBT_HELP).map(([name, spec]) => `  ${name.padEnd(nameWidth)}  ${spec.purpose}`),
  ].join("\n");
}

function renderInstallHelp(): string {
  return renderLeafHelp("install", INSTALL_USAGE, {
    purpose: INSTALL_ROOT_PURPOSE,
    details: "--all continues past failures and fails if any harness failed.",
  });
}

function rootRows(entries: readonly (readonly [string, { purpose: string }])[]): string[] {
  return entries.map(([name, spec]) => `  ${name.padEnd(10)} ${spec.purpose}`);
}

export function renderRootHelp(): string {
  return [
    "keiyaku \u2014 Contract, Debt, and Akuma control for one repository",
    "",
    "usage  keiyaku <command> [options]",
    "      keiyaku <command> --help   shows that command's complete usage",
    "",
    "Contract \u2014 standing acceptance",
    ...rootRows(Object.entries(CONTRACT_HELP).filter(([command]) => command !== "settings")),
    "",
    "Debt \u2014 unresolved-work ledger",
    "  debt       Debt coordination; see `keiyaku debt --help`.",
    "",
    "Akuma \u2014 contracted demons",
    ...rootRows(Object.entries(AKUMA_HELP)),
    "",
    "Workspace",
    ...rootRows([
      ["install", { purpose: INSTALL_ROOT_PURPOSE }],
      ["settings", CONTRACT_HELP.settings],
      ["whoami", WHOAMI_HELP],
    ]),
    "",
    "Package",
    "  --version  Print the running package version.",
    "",
    "Global options:",
    "  -C, --cwd <path>    Set the invocation working directory.",
    "  --repo <path>       Select the Git repository coordinate where applicable.",
    "",
    "Outcomes:  exit 0 accepted \u00b7 1 refused \u00b7 2 retryable \u00b7 3 failed \u00b7 4 unsatisfied \u00b7 64 usage \u00b7 75 incomplete",
  ].join("\n");
}

export function renderHelp(coordinate: CliHelpCoordinate): string {
  switch (coordinate.kind) {
    case "root":
      return renderRootHelp();
    case "contract":
      return renderContractHelp(coordinate.command);
    case "akuma":
      return renderAkumaHelp(coordinate.action);
    case "debt":
      return renderDebtHelp(coordinate.action);
    case "install":
      return renderInstallHelp();
    case "whoami":
      return renderLeafHelp("whoami", WHOAMI.usage, WHOAMI_HELP);
  }
}
