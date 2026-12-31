import { createHash } from "node:crypto";
import type { DecodedContractDocument } from "./types.js";
import { contractDocumentRefusal as refusal, decodeDocumentEnvelope } from "./envelope.js";
import { sectionContent } from "../markdown/query.js";
import type { DocumentNode, SectionNode } from "../markdown/types.js";
import { documentKey, documentSegmentKey } from "../core/facts/types.js";
import { decodeRegionOrRefusal } from "./region.js";
import { decodeVerification } from "./verification.js";
import type { VerificationDefinition } from "../verification/declaration.js";

const REQUIRED_SECTIONS = { intent: "Intent", design: "Design", region: "Region" };
const RESERVED_SECTIONS = new Set(["gates", "pipeline", "after", "arc", "fulfillment"]);

function digest(value: string): string {
  return createHash("sha256").update(Buffer.from(value, "utf8")).digest("hex");
}

function prose(document: DocumentNode, section: SectionNode): string {
  const value = sectionContent(document, section);
  if (value.trim().length === 0) refusal(`contract section '${section.title}' is empty`);
  return value;
}

function validateSectionNames(sections: ReadonlyMap<string, SectionNode>, allowLegacy: boolean) {
  const intentName =
    allowLegacy && !sections.has("intent") && ["context", "objective", "criteria"].every((name) => sections.has(name))
      ? "objective"
      : "intent";
  for (const [name, title] of Object.entries(REQUIRED_SECTIONS)) {
    if (!sections.has(name === "intent" ? intentName : name)) refusal(`contract document is missing ## ${title}`);
  }
  for (const name of sections.keys()) {
    if (RESERVED_SECTIONS.has(name)) refusal(`${name} is not a contract Markdown section`);
  }
  return intentName;
}

export function decodeContractDocument(
  source: string,
  options: Readonly<{ requireTimeout?: boolean; allowLegacySections?: boolean }> = {},
): DecodedContractDocument {
  const { document, title, sections } = decodeDocumentEnvelope(source);
  const intentName = validateSectionNames(sections, options.allowLegacySections === true);
  const verificationSection = sections.get("verification");
  const verification =
    verificationSection === undefined
      ? undefined
      : decodeVerification(verificationSection, prose(document, verificationSection), options.requireTimeout === true);
  const intent = prose(document, sections.get(intentName)!);
  const design = prose(document, sections.get("design")!);
  const region = decodeRegionOrRefusal(document, sections.get("region")!);
  const extensions = [];
  const segments = [];
  let verificationSegment = null;
  for (const [name, section] of sections) {
    if (name !== "verification" && !Object.hasOwn(REQUIRED_SECTIONS, name)) {
      const content = sectionContent(document, section);
      if (content.trim().length === 0) refusal(`extension '${section.title}' is empty`);
      extensions.push({ title: section.title, content });
    }
    const key = documentSegmentKey(`segment:sha256:${digest(source.slice(section.span.start, section.span.end))}`);
    segments.push(key);
    if (section === verificationSection) verificationSegment = key;
  }
  return {
    title: title.title,
    intent,
    design,
    region,
    verification: verification?.declarations ?? [],
    ...(verification === undefined ? {} : { verificationBody: verification.body }),
    extensions,
    document: { bytes: source, key: documentKey(`document:sha256:${digest(source)}`) },
    segments,
    verificationSegment,
    ...(intentName === "objective" ? { legacySections: true } : {}),
  };
}

export function verificationDefinition(document: DecodedContractDocument): VerificationDefinition | null {
  return document.verificationSegment === null
    ? null
    : { segment: document.verificationSegment, declarations: document.verification };
}
