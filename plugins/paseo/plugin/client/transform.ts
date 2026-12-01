import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import {
  buildKeiyakuToolCard,
  KEIYAKU_TOOL_KIND,
  KEIYAKU_TOOL_VERSION,
} from "../shared/timeline-tool.js";

export const keiyakuToolTimelineTransformer: PluginTimelineTransformerContribution<"tool_call"> = {
  id: "keiyaku-tool-card",
  query: { itemType: "tool_call" },
  transform({ item, phase }) {
    const data = buildKeiyakuToolCard(item, phase);
    if (data === null) return undefined;
    return {
      items: [
        {
          type: "plugin",
          kind: KEIYAKU_TOOL_KIND,
          version: KEIYAKU_TOOL_VERSION,
          data,
        },
      ],
    };
  },
};
