import { createHash } from "node:crypto";
import { KeiyakuError } from "../errors.js";
import type { ContractBody, DecodedContractDocument } from "./types.js";
import { decodeDocumentEnvelope } from "./envelope.js";
import { sectionContent } from "../markdown/query.js";
import type { DocumentNode, SectionNode, SourceSpan } from "../markdown/types.js";
import { documentKey, documentSegmentKey, type DocumentKey, type DocumentSegmentKey } from "../core/facts/types.js";
import { CONTRACT_SECTIONS, RESERVED_SECTIONS, type ContractSectionName } from "./shape.js";
import { decodeRegionOrRefusal } from "./region.js";
import { decodeVerification, VerificationDocumentError } from "./verification.js";
import type { VerificationDefinition } from "../verification/declaration.js";

type RequiredSectionName = {
  [Name in ContractSectionName]: (typeof CONTRACT_SECTIONS)[Name]["required"] extends true ? Name : never;
}[ContractSectionName];

function refusal(message: string): never {
  throw new KeiyakuError("invalid-input", message, { code: "contract-document" });
}

function digest(value: string): string {
  return createHash("sha256").update(Buffer.from(value, "utf8")).digest("hex");
}

function mintDocumentKey(source: string): DocumentKey {
  return documentKey(`document:sha256:${digest(source)}`);
}

function mintDocumentSegmentKey(source: string, span: SourceSpan): DocumentSegmentKey {
  return documentSegmentKey(`segment:sha256:${digest(source.slice(span.start, span.end))}`);
}

function isLegacyContract(sections: ReadonlyMap<string, SectionNode>): boolean {
  return !sections.has("intent") && sections.has("context") && sections.has("objective") && sections.has("criteria");
}

function requireSections(sections: ReadonlyMap<string, SectionNode>, allowLegacy: boolean): boolean {
  const legacy = allowLegacy && isLegacyContract(sections);
  for (const [name, spec] of Object.entries(CONTRACT_SECTIONS)) {
    if (name === "intent" && legacy) continue;
    if (spec.required && !sections.has(name)) refusal(`contract document is missing ## ${spec.title}`);
  }
  return legacy;
}

function requiredSection(sections: ReadonlyMap<string, SectionNode>, name: RequiredSectionName): SectionNode {
  return sections.get(name)!;
}

function prose(document: DocumentNode, section: SectionNode): string {
  const value = sectionContent(document, section);
  if (value.trim().length === 0) refusal(`contract section '${section.title}' is empty`);
  return value;
}

function verification(document: DocumentNode, section: SectionNode, options: Readonly<{ requireTimeout?: boolean }>) {
  if (sectionContent(document, section).trim().length === 0) refusal(`contract section '${section.title}' is empty`);
  try {
    return decodeVerification(document, section, options);
  } catch (error) {
    if (error instanceof VerificationDocumentError) refusal(error.message);
    throw error;
  }
}

export function decodeContractDocument(
  source: string,
  options: Readonly<{ requireTimeout?: boolean; allowLegacySections?: boolean }> = {},
): DecodedContractDocument {
  let envelope: ReturnType<typeof decodeDocumentEnvelope>;
  try {
    envelope = decodeDocumentEnvelope(source, "contract");
  } catch (error) {
    refusal(error instanceof Error ? error.message : String(error));
  }
  const { document, title, sections, sectionNodes } = envelope;
  const legacy = requireSections(sections, options.allowLegacySections === true);
  // sections keeps authored order, so the first reserved heading in the source is refused first.
  for (const name of sections.keys()) {
    if (RESERVED_SECTIONS.has(name)) refusal(`${name} is not a contract Markdown section`);
  }
  const verificationSection = sections.get("verification");
  const decodedVerification =
    verificationSection === undefined ? undefined : verification(document, verificationSection, options);
  const body: ContractBody = {
    title: title.title,
    intent: prose(document, legacy ? sections.get("objective")! : requiredSection(sections, "intent")),
    design: prose(document, requiredSection(sections, "design")),
    region: decodeRegionOrRefusal(document, requiredSection(sections, "region")),
    verification: decodedVerification?.declarations ?? [],
    ...(decodedVerification === undefined ? {} : { verificationBody: decodedVerification.body }),
    extensions: [...sections.entries()]
      .filter(([name]) => !Object.hasOwn(CONTRACT_SECTIONS, name))
      .map(([, section]) => {
        const content = sectionContent(document, section);
        if (content.trim().length === 0) refusal(`extension '${section.title}' is empty`);
        return { title: section.title, content };
      }),
  };
  const segments = sectionNodes.map((section) => mintDocumentSegmentKey(document.source, section.span));
  return {
    ...body,
    document: { bytes: source, key: mintDocumentKey(source) },
    segments,
    verificationSegment:
      verificationSection === undefined ? null : mintDocumentSegmentKey(document.source, verificationSection.span),
    ...(legacy ? { legacySections: true } : {}),
  };
}

export function verificationDefinition(document: DecodedContractDocument): VerificationDefinition | null {
  if (document.verificationSegment === null) return null;
  return {
    segment: document.verificationSegment,
    declarations: document.verification,
  };
}
