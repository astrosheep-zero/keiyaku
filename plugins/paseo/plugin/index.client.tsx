import type { PluginClientContext } from "@getpaseo/plugin/client";
import { KeiyakuToolCard } from "./client/keiyaku-card.js";
import { keiyakuToolTimelineTransformer } from "./client/transform.js";
import {
  KEIYAKU_TOOL_KIND,
  KEIYAKU_TOOL_VERSION,
  keiyakuToolCardSchema,
} from "./shared/timeline-tool.js";

export default function contribute(client: PluginClientContext) {
  const removeTransformer = client.addTimelineTransformer(keiyakuToolTimelineTransformer);
  const removeRenderer = client.addTimelineRenderer({
    kind: KEIYAKU_TOOL_KIND,
    version: KEIYAKU_TOOL_VERSION,
    schema: keiyakuToolCardSchema,
    Component: KeiyakuToolCard,
  });
  return () => {
    removeRenderer();
    removeTransformer();
  };
}
