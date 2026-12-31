import { KeiyakuError } from "./errors.js";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type SettingsScope = "project" | "user";
type SettingsJsonObject = { readonly [key: string]: SettingsJsonValue };
type SettingsJsonArray = readonly SettingsJsonValue[];
export type SettingsJsonValue = null | boolean | number | string | SettingsJsonArray | SettingsJsonObject;
export type SettingsScopeState =
  | Readonly<{ kind: "absent"; path?: string }>
  | Readonly<{ kind: "failed"; path: string; diagnostic: string }>
  | Readonly<{ kind: "read"; path: string }>;
export type SettingsEntry = Readonly<{
  value: SettingsJsonValue;
  source: SettingsScope;
  shadows?: true;
}>;
export type SettingsNamespaceFailure = Readonly<{ scope: SettingsScope; diagnostic?: string }>;
export type SettingsNamespaceView =
  | Readonly<{ kind: "read"; entries?: Readonly<Record<string, SettingsEntry>> }>
  | Readonly<{
      kind: "failed";
      entries?: Readonly<Record<string, SettingsEntry>>;
      failures: readonly SettingsNamespaceFailure[];
    }>;
export type Settings = Readonly<{
  scopes: Readonly<{ project: SettingsScopeState; user: SettingsScopeState }>;
  namespaces?: Readonly<Record<string, SettingsNamespaceView>>;
  namespace(name: string): SettingsNamespaceView;
}>;

export type SettingsInput = Readonly<{ cwd?: string; home?: string }>;

export function settingsError(message: string): KeiyakuError {
  return new KeiyakuError("invalid-input", message, { code: "settings" });
}

export function settingsNamespaceFailure(
  settings: Settings,
  view: Extract<SettingsNamespaceView, { kind: "failed" }>,
): never {
  throw settingsError(
    view.failures
      .map((failure) => {
        const scope = settings.scopes[failure.scope];
        return `${failure.scope}: ${failure.diagnostic ?? (scope.kind === "failed" ? scope.diagnostic : "namespace unavailable")}`;
      })
      .join("; "),
  );
}

type LoadedScope = Readonly<{
  state: SettingsScopeState;
  root?: Readonly<Record<string, SettingsEntry["value"]>>;
}>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function freezeJson<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) freezeJson(item);
    return Object.freeze(value);
  }
  if (object(value)) {
    for (const item of Object.values(value)) freezeJson(item);
    return Object.freeze(value);
  }
  return value;
}

export function boundedDiagnostic(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const limit = 500;
  const omission = "...";
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - omission.length);
  return `${/[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix}${omission}`;
}

async function readScope(path: string): Promise<LoadedScope> {
  let bytes: string;
  try {
    bytes = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: { kind: "absent", path } };
    return { state: { kind: "failed", path, diagnostic: boundedDiagnostic(error) } };
  }
  try {
    const decoded: SettingsEntry["value"] = JSON.parse(bytes);
    if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded))
      throw new TypeError("settings root must be an object");
    const root = freezeJson(decoded as SettingsJsonObject);
    return { state: { kind: "read", path }, root };
  } catch (error) {
    return { state: { kind: "failed", path, diagnostic: boundedDiagnostic(error) } };
  }
}

function namespaceEntries(
  name: string,
  scope: SettingsScope,
  loaded: LoadedScope,
): Readonly<{
  present: boolean;
  entries: Readonly<Record<string, SettingsEntry>>;
  failure?: SettingsNamespaceFailure;
}> {
  if (loaded.state.kind === "failed") return { present: false, entries: {}, failure: { scope } };
  if (loaded.root === undefined || !Object.hasOwn(loaded.root, name)) return { present: false, entries: {} };
  const value = loaded.root[name];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { present: false, entries: {}, failure: { scope, diagnostic: `${name} must be an object of named values` } };
  }
  const record = value as SettingsJsonObject;
  return {
    present: true,
    entries: Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((entryName) => [
          entryName,
          Object.freeze({
            value: record[entryName]!,
            source: scope,
          }),
        ]),
    ),
  };
}

function settingsFromScopes(project: LoadedScope, user: LoadedScope): Settings {
  function resolveNamespace(name: string): SettingsNamespaceView {
    const fromUser = namespaceEntries(name, "user", user);
    const fromProject = namespaceEntries(name, "project", project);
    const names = [...new Set([...Object.keys(fromUser.entries), ...Object.keys(fromProject.entries)])].sort();
    const entries = Object.freeze(
      Object.fromEntries(
        names.map((entryName) => {
          const higher = Object.hasOwn(fromProject.entries, entryName) ? fromProject.entries[entryName] : undefined;
          const lower = Object.hasOwn(fromUser.entries, entryName) ? fromUser.entries[entryName] : undefined;
          return [
            entryName,
            higher === undefined
              ? lower!
              : Object.freeze({
                  ...higher,
                  ...(lower === undefined ? {} : { shadows: true as const }),
                }),
          ];
        }),
      ),
    );
    const failures = freezeJson(
      [fromUser.failure, fromProject.failure].filter(
        (failure): failure is SettingsNamespaceFailure => failure !== undefined,
      ),
    );
    const resolved = fromUser.present || fromProject.present ? { entries } : {};
    return failures.length === 0
      ? Object.freeze({ kind: "read" as const, ...resolved })
      : Object.freeze({ kind: "failed" as const, ...resolved, failures });
  }
  function namespace(name: string): SettingsNamespaceView {
    if (typeof name !== "string" || name.trim().length === 0)
      throw new KeiyakuError("invalid-input", "settings namespace must be nonblank");
    return resolveNamespace(name);
  }
  const names = [...new Set([user, project].flatMap((scope) => Object.keys(scope.root ?? {})))].sort();
  return Object.freeze({
    scopes: freezeJson({ project: project.state, user: user.state }),
    ...(names.length === 0
      ? {}
      : { namespaces: Object.freeze(Object.fromEntries(names.map((name) => [name, resolveNamespace(name)]))) }),
    namespace,
  });
}

async function canonicalCoordinate(path: string): Promise<string> {
  const resolvedPath = resolve(path);
  try {
    return await realpath(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

async function loadSettings(input: SettingsInput = {}): Promise<Settings> {
  if (!object(input)) throw new KeiyakuError("invalid-input", "settings input must be an object");
  for (const key of Object.keys(input))
    if (key !== "cwd" && key !== "home")
      throw new KeiyakuError("invalid-input", `settings input has unknown field: ${key}`);
  for (const field of ["cwd", "home"] as const) {
    const value = input[field];
    if (value !== undefined && (typeof value !== "string" || value.trim().length === 0))
      throw new KeiyakuError("invalid-input", `settings ${field} must be a nonblank string`);
  }
  const projectDirectory = input.cwd === undefined ? undefined : await canonicalCoordinate(join(input.cwd, ".keiyaku"));
  const userDirectory = await canonicalCoordinate(input.home ?? join(homedir(), ".keiyaku"));
  const project =
    projectDirectory === undefined || projectDirectory === userDirectory
      ? { state: { kind: "absent" as const } }
      : await readScope(join(projectDirectory, "settings.json"));
  const user = await readScope(join(userDirectory, "settings.json"));
  return settingsFromScopes(project, user);
}

export const Settings = Object.freeze({ load: loadSettings });

/** Read only the project scope owned by a materialized candidate snapshot. */
export async function projectSettings(root: string): Promise<Settings> {
  if (typeof root !== "string" || root.trim().length === 0)
    throw new KeiyakuError("invalid-input", "settings root must be a nonblank string");
  return settingsFromScopes(await readScope(join(resolve(root), ".keiyaku", "settings.json")), {
    state: { kind: "absent" },
  });
}
