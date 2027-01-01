import type { VerbName } from "./keiyaku-verbs.js";

export type RepoUse = "none" | "optional" | "required" | "world-or-repo";
type Selection = Readonly<{ selector?: string; selectors?: readonly string[]; contract?: string }>;
type RepoPolicy = RepoUse | ((input: Selection) => RepoUse);
const repoPolicies: Record<VerbName, RepoPolicy> = {
  bind: "required",
  amend: "required",
  deliver: "required",
  verify: "required",
  review: "required",
  abandon: "required",
  reconcile: ({ selector }) =>
    selector === undefined ? "world-or-repo" : selector.startsWith("kei/") ? "required" : "none",
  region: "required",
  report: "none",
  surveil: "none",
  tell: "none",
  settings: "none",
  nuke: "none",
  "debt.add": "none",
  "debt.addDocument": "none",
  "debt.update": "none",
  "debt.doctor": "none",
  kanshi: "optional",
  whoami: "optional",
  fork: "optional",
  status: ({ selector }) => (selector === undefined || selector.startsWith("kei/") ? "required" : "optional"),
  show: ({ selector }) => (selector?.startsWith("debt/") ? "none" : "required"),
  ls: ({ selector }) =>
    selector === "kei/" ? "required" : selector === "debt/" || selector === "names" ? "none" : "optional",
  history: ({ selector }) => (selector === undefined || selector.startsWith("kei/") ? "required" : "none"),
  kill: "none",
  wait: ({ selectors }) => (selectors?.some((selector) => selector.startsWith("kei/")) ? "required" : "none"),
  spawn: ({ contract }) => (contract === undefined ? "none" : "required"),
};

export function isRepoCoordinate(value: unknown): value is string {
  return typeof value === "string" && /\S/u.test(value) && !value.includes("\0");
}

export function repoUse(name: VerbName, input: object): RepoUse {
  const policy = repoPolicies[name];
  return typeof policy === "function" ? policy(input as Selection) : policy;
}
