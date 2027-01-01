import { KeiyakuError } from "../errors.js";
import { normalizeTitle } from "../markdown/query.js";
import { decodeContractDocument } from "./decode.js";
import type { DecodedContractDocument } from "./types.js";
import { requireVerificationTimeout } from "./verification.js";

export type DocumentEdit = Readonly<{
  oldText: string;
  newText: string;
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
  for (const section of ["intent", "design", "region", "verification"] as const) {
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
    if (edit.oldText.length === 0) refusal(`${label} oldText must be nonempty`);
    if (edit.oldText === edit.newText) refusal(`${label} oldText and newText are identical`);
  }
  return (current) => {
    let bytes = current.document.bytes;
    for (const [index, edit] of edits.entries()) {
      const label = edits.length === 1 ? "amend edit" : `amend edit #${index + 1}`;
      const match = bytes.indexOf(edit.oldText);
      if (match === -1)
        refusal(`${label} oldText did not match the current Contract document (use show to inspect current text)`);
      if (bytes.indexOf(edit.oldText, match + 1) !== -1)
        refusal(`${label} oldText matched multiple times; include more surrounding context`);
      bytes = `${bytes.slice(0, match)}${edit.newText}${bytes.slice(match + edit.oldText.length)}`;
    }
    if (bytes === current.document.bytes) refusal("amend edits produced no change");
    const amended = decodeContractDocument(bytes);
    const changed = changedDocumentParts(current, amended);
    if (changed.includes("verification")) amended.verification.forEach(requireVerificationTimeout);
    return {
      document: amended,
      changedSections: new Set(changed.length === 0 ? ["document"] : changed),
    };
  };
}
