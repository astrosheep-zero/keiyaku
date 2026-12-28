export const CONTRACT_SECTIONS = {
  intent: { title: "Intent", required: true },
  design: { title: "Design", required: true },
  region: { title: "Region", required: true },
  verification: { title: "Verification", required: false },
} as const;

export const RESERVED_SECTIONS: ReadonlySet<string> = new Set(["gates", "pipeline", "after", "arc", "fulfillment"]);

export type ContractSectionName = keyof typeof CONTRACT_SECTIONS;
