import { contractIdSchema } from "../git/identity.js";
import type { ContractId } from "../core/facts/types.js";

export { contractIdSchema };

export type DispatchAssociation =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "associated"; contractId: ContractId }>
  | Readonly<{ kind: "failed"; diagnostic: string }>;

export const NO_DISPATCH_ASSOCIATION: DispatchAssociation = { kind: "none" };
