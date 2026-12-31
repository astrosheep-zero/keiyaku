import {
  Attribution,
  type AkumaCaller,
  type AttributionActionKind,
  type AttributionActionRecord,
  type AttributionEntityFamily,
  type AttributionOrigin,
  type ExecutionAttribution,
  type InvocationExecution,
  type ListActionsFilter,
  type WorldRoot,
} from "@astrosheep/keiyaku";

declare const world: WorldRoot;
declare const caller: AkumaCaller;
const attribution = Attribution.of(world);
const origin: Promise<AttributionOrigin | null> = attribution.origin("kei/example");
const origins: Promise<ReadonlyMap<string, AttributionOrigin>> = attribution.origins(["kei/example"]);
const family: AttributionEntityFamily = "contract";
const fleet: Promise<readonly string[]> = attribution.fleet(caller, family);
const action: AttributionActionKind = "bind";
const provenance: ExecutionAttribution = { model: "model" };
const invocation: InvocationExecution = provenance;
const filter: ListActionsFilter = { ...provenance, action };
const actions: Promise<readonly AttributionActionRecord[]> = attribution.actions(filter);
void [origin, origins, fleet, actions, invocation];
