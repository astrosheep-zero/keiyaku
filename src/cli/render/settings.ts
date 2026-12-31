import type { Settings, SettingsScopeState } from "../../settings.js";
import { opaqueCoordinate, previewLines } from "./terminal.js";
import { fieldName, namedValueLines } from "./value.js";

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
