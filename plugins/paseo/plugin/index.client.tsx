import type { PluginClientContext } from "@getpaseo/plugin/client";
import { KANSHI_PANEL_ID, createKeiyakuKanshiSurfaces } from "./client/kanshi-capsule.js";
import { createKanshiStore } from "./client/kanshi-store.js";
import { KeiyakuToolCard } from "./client/keiyaku-card.js";
import { keiyakuToolTimelineTransformer } from "./client/transform.js";
import {
  KEIYAKU_TOOL_KIND,
  KEIYAKU_TOOL_VERSION,
  keiyakuToolCardSchema,
} from "./shared/timeline-tool.js";

export default function contribute(client: PluginClientContext) {
  const store = createKanshiStore(client);
  const { KeiyakuComposerCapsule, KanshiWorkspacePanel } = createKeiyakuKanshiSurfaces(store);
  const removals = [
    client.addTimelineTransformer(keiyakuToolTimelineTransformer),
    client.addTimelineRenderer({
      kind: KEIYAKU_TOOL_KIND,
      version: KEIYAKU_TOOL_VERSION,
      schema: keiyakuToolCardSchema,
      Component: KeiyakuToolCard,
    }),
    client.addComposerPillItem({
      id: "keiyaku-kanshi",
      title: "Keiyaku",
      Component: KeiyakuComposerCapsule,
    }),
    client.addWorkspacePanel({
      id: KANSHI_PANEL_ID,
      title: "Kanshi",
      icon: "ScrollText",
      locations: ["workspace", "explorer"],
      Component: KanshiWorkspacePanel,
    }),
    client.addCommandCenterItem({
      id: "open-keiyaku-kanshi",
      title: "Open Keiyaku Kanshi",
      icon: "ScrollText",
      context: "workspace",
      keywords: ["keiyaku", "kanshi", "contracts", "akuma", "debts", "board"],
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: KANSHI_PANEL_ID });
      },
    }),
    client.addSlashCommand({
      name: "kanshi",
      description: "Open Keiyaku Kanshi board",
      argumentHint: "",
      context: "workspace",
      onSubmit({ workspaceLayout }) {
        workspaceLayout.open({ panelId: KANSHI_PANEL_ID });
      },
    }),
  ];
  return () => {
    for (const remove of removals.reverse()) remove();
    store.dispose();
  };
}
