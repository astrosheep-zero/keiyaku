import type { Settings, SettingsJsonValue, SettingsScopeState } from "../../settings.js";
import { opaqueCoordinate, previewLines, quotedText } from "./terminal.js";

export function renderSettingsText(value: Omit<Settings, "namespace">): string {
  const lines = ["settings", ...scopeLines("user", value.scopes.user), ...scopeLines("project", value.scopes.project)];
  for (const [name, view] of Object.entries(value.namespaces ?? {})) {
    lines.push("", `  ${fieldName(name)}${view.kind === "failed" ? "  failed" : ""}`);
    if (view.kind === "failed") {
      for (const failure of view.failures) {
        const diagnostic = failure.diagnostic;
        lines.push(`    ! ${failure.scope}`, ...(diagnostic === undefined ? [] : previewLines(diagnostic, "      ")));
      }
    }
    for (const [entryName, entry] of Object.entries(view.entries ?? {})) {
      const provenance = `  (${entry.source}${entry.shadows ? " · shadows user" : ""})`;
      if (name === "env") lines.push(`    ${fieldName(entryName)}${provenance}`);
      else lines.push(...namedValueLines(entryName, entry.value, "    ", provenance, name === "providers"));
    }
  }
  return lines.join("\n");
}

function scopeLines(name: string, value: SettingsScopeState): readonly string[] {
  return [
    `  ${name}  ${value.kind}${value.path === undefined ? "" : ` · ${opaqueCoordinate(value.path)}`}`,
    ...(value.kind === "failed" ? previewLines(value.diagnostic, "    ") : []),
  ];
}

function fieldName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(name) ? name : quotedText(name);
}

type Scalar = null | boolean | number | string;

function isScalar(value: SettingsJsonValue): value is Scalar {
  return value === null || typeof value !== "object";
}

function scalarText(value: Scalar): string {
  return typeof value === "string" ? quotedText(value) : String(value);
}

function inlineValue(value: SettingsJsonValue): string | undefined {
  if (isScalar(value)) return scalarText(value);
  if (!Array.isArray(value)) return Object.keys(value).length === 0 ? "{}" : undefined;
  if (!value.every(isScalar)) return undefined;
  const line = `[${value.map(scalarText).join(", ")}]`;
  return line.length <= 80 ? line : undefined;
}

function blockValueLines(value: SettingsJsonValue, provider: boolean): readonly string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item: SettingsJsonValue) => {
      const inline = inlineValue(item);
      const lines = inline === undefined ? blockValueLines(item, false) : [inline];
      return lines.map((line, index) => `${index === 0 ? "- " : "  "}${line}`);
    });
  }
  return Object.entries(value ?? {}).flatMap(([key, item]) => {
    if (provider && key === "env" && !isScalar(item) && !Array.isArray(item)) {
      const names = Object.keys(item).sort().map(fieldName);
      return [`env  ${names.length === 0 ? "{}" : `[${names.join(", ")}]`}`];
    }
    return namedValueLines(key, item);
  });
}

/** Opaque values retain exact keys, scalar types, and collection boundaries. */
export function namedValueLines(
  name: string,
  value: SettingsJsonValue,
  indent = "",
  suffix = "",
  provider = false,
): readonly string[] {
  const label = `${indent}${fieldName(name)}`;
  const inline = inlineValue(value);
  if (inline !== undefined) return [`${label}  ${inline}${suffix}`];
  return [`${label}${suffix}`, ...blockValueLines(value, provider).map((line) => `${indent}  ${line}`)];
}
