import { KeiyakuError } from "../errors.js";
import { normalizeTitle } from "../markdown/query.js";
import { decodeContractDocument } from "./decode.js";
import type { DecodedContractDocument } from "./types.js";

export type DocumentEdit = Readonly<{
  old: string;
  new: string;
}>;

function refusal(message: string): never {
  throw new KeiyakuError("invalid-input", message);
}

function sectionValue(document: DecodedContractDocument, section: string): string | undefined {
  switch (section) {
    case "intent":
    case "design":
      return document[section].trim();
    case "region":
      return JSON.stringify(document.region);
    case "verification":
      return JSON.stringify([document.verificationBody?.trim() ?? null, document.verification]);
    default: {
      const extension = document.extensions.find((entry) => normalizeTitle(entry.title) === section);
      return extension === undefined ? undefined : JSON.stringify([extension.title, extension.content.trim()]);
    }
  }
}

function changedDocumentParts(current: DecodedContractDocument, amended: DecodedContractDocument): readonly string[] {
  const changes: string[] = [];
  if (current.title !== amended.title) changes.push("title");
  const bothLegacy = current.legacySections === true && amended.legacySections === true;
  for (const section of ["intent", "design", "region", "verification"] as const) {
    if (section === "intent" && bothLegacy) continue;
    if (sectionValue(current, section) !== sectionValue(amended, section)) changes.push(section);
  }
  const extensions = new Set([
    ...current.extensions.map((extension) => normalizeTitle(extension.title)),
    ...amended.extensions.map((extension) => normalizeTitle(extension.title)),
  ]);
  for (const extension of extensions) {
    if (sectionValue(current, extension) !== sectionValue(amended, extension)) changes.push(extension);
  }
  return changes;
}

/** Validate edit syntax before any repository observation; current-dependent application stays pure. */
export function prepareAmendDocument(edits: readonly DocumentEdit[]): (current: DecodedContractDocument) => Readonly<{
  document: DecodedContractDocument;
  changedSections: ReadonlySet<string>;
}> {
  if (edits.length === 0) refusal("amend requires at least one edit");
  for (const [index, edit] of edits.entries()) {
    const label = edits.length === 1 ? "amend edit" : `amend edit #${index + 1}`;
    if (edit.old.length === 0) refusal(`${label} old string must be nonempty`);
    if (edit.old === edit.new) refusal(`${label} old and new strings are identical`);
  }
  return (current) => {
    let bytes = current.document.bytes;
    for (const [index, edit] of edits.entries()) {
      const label = edits.length === 1 ? "amend edit" : `amend edit #${index + 1}`;
      const match = bytes.indexOf(edit.old);
      if (match === -1)
        refusal(`${label} old string did not match the current Contract document (use show to inspect current text)`);
      if (bytes.indexOf(edit.old, match + 1) !== -1)
        refusal(`${label} old string matched multiple times; include more surrounding context`);
      bytes = `${bytes.slice(0, match)}${edit.new}${bytes.slice(match + edit.old.length)}`;
    }
    if (bytes === current.document.bytes) refusal("amend edits produced no change");
    const decodeOptions = current.legacySections === true ? { allowLegacySections: true } : {};
    const decoded = decodeContractDocument(bytes, decodeOptions);
    const amended =
      sectionValue(current, "verification") !== sectionValue(decoded, "verification")
        ? decodeContractDocument(bytes, { ...decodeOptions, requireTimeout: true })
        : decoded;
    const changed = changedDocumentParts(current, amended);
    return {
      document: amended,
      changedSections: new Set(changed.length === 0 ? ["document"] : changed),
    };
  };
}
