/** One description for the MCP server and its native Pi namespace. */
export function serverDescription(version: string): string {
  return `Keiyaku ${version}. Git Contracts, Akumas, Debts, and surveillance. Optional cwd: working directory; repo: Contract Git repo override.`;
}

export function serverInstructions(): string {
  return `Coordinates: cwd is the working directory; repo overrides the Contract Git repo when used.
Common calls (? = optional). In Pi codemode, prefix tool names with keiyaku_.
Observe: kanshi({}); ls({selector: "kei" | "debt" | "aku" | "aku/<name>" | "names", mine?, lifecycle?: "active" | "settled" | "all", limit?}).
  ls requires a selector, even with mine; names lists spawnable Akuma names without instance filters.
  status({selector?}); show({selector?}); history({selector?, item?, limit?}); region({selector? | paths? | shared?}).
Contracts: bind({terms | forkOf, target?, gates?, after?, debt?}); terms is Markdown, gates: [] disables gates.
  amend({selector?, reason, edits?: [{oldText, newText}], target?, gates?, after?}); supply a nonblank reason and at least one change.
  verify({selector?, index?, includeDirty?}); deliver({selector?, dryRun?, includeDirty?}); review({selector?, verdict: "satisfied" | "unsatisfied", summary}).
  abandon({selector?, reason?}); omit a Contract selector in its worktree.
Reconcile: reconcile({selector?, retryHooks?}); kei/... repairs Contract effects, aku/... or @alias upgrades one Heart (no retryHooks), omission reconciles the available repo and existing invocation World.
Akumas: spawn({akumaName, prompt?, alias?, contract?, workdir?}); tell({selector, prompt, interrupt?, wait?}); fork({selector, at?, prompt?, alias?}).
  kill({selector}); report({text}); surveil({selector, off?}) (off: true to unsurveil). Address an Akuma by aku/... or @alias.
  wait({selectors: [...], completion?: "any" | "all", duration?}); takes Contract IDs, Akuma IDs, aliases, or Akuma globs.
  MCP wait is synchronous/blocking: use a short duration ("0ms" for a snapshot). For long waits use CLI keiyaku wait --duration ... when the host supports background shell tasks.
Debts: debt_add({title, body?, priority?, needs?}); debt_update({debt, title?, body?, edits?: [{oldText, newText}], state?, note?, priority?, needs?}).`;
}
