import { matchesKey, ScrollView, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import type { KanshiReport } from "../kanshi/report.js";
import { deliveryOwner } from "../library/keiyaku-attribution.js";
import { isKeiyakuError } from "../errors.js";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Kanshi } from "../kanshi/index.js";
import { Repo } from "../library/repo.js";
import { World } from "../world.js";
import { akumaCallerFromEnvironment } from "../library/keiyaku-identity.js";
import type { KeiyakuFor } from "../library/keiyaku.js";
import { renderKanshiBoard } from "./presentation.js";

type Board = KanshiReport | Readonly<{ error: string }>;

export function boardOverlay(
  board: Board,
  tui: Pick<TUI, "terminal" | "requestRender">,
  theme: Theme,
  done: () => void,
  options?: Readonly<{ owner?: string }>,
) {
  let cachedWidth = -1;
  let cachedBody: string[] = [];
  const content = {
    invalidate() {
      cachedWidth = -1;
    },
    render(width: number): string[] {
      if (width === cachedWidth) return cachedBody;
      const pad = width >= 20 ? 1 : 0;
      const formatted = renderKanshiBoard(board, Math.max(1, width - pad * 2), theme, options);
      cachedBody = pad === 0 ? formatted : formatted.map((line) => (line === "" ? "" : ` ${line}`));
      cachedWidth = width;
      return cachedBody;
    },
  };
  const view = new ScrollView(content, { scrollbar: "hidden" });
  return {
    invalidate: () => content.invalidate(),
    handleInput(data: string): void {
      if (matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q" || data === "Q") return done();
      if (matchesKey(data, "home")) view.scrollToStart();
      else if (matchesKey(data, "end")) view.scrollToEnd();
      else if (matchesKey(data, "up") || data === "k") view.scrollBy(-1);
      else if (matchesKey(data, "down") || data === "j") view.scrollBy(1);
      else if (matchesKey(data, "pageUp")) view.scrollBy(-view.viewportHeight);
      else if (matchesKey(data, "pageDown")) view.scrollBy(view.viewportHeight);
    },
    render(width: number): string[] {
      const body = content.render(width);
      const height = Math.max(1, tui.terminal.rows - 6);
      view.updateLayout(body.length, height, () => tui.requestRender());
      const start = view.scrollTop;
      const visible = body.slice(start, start + height);
      const position = body.length > height ? `  ${start + 1}-${start + visible.length}/${body.length}` : "";
      const hint = position ? "q close · up/down · pgup/pgdn · home/end" : "q close";
      const pad = width >= 20 ? " " : "";
      const inner = Math.max(1, width - pad.length * 2);
      return [
        `${pad}${theme.fg("accent", truncateToWidth(`Keiyaku · World${position}`, inner))}`,
        "",
        ...visible,
        "",
        `${pad}${theme.fg("muted", truncateToWidth(hint, inner))}`,
      ];
    },
  };
}

const countValue = (section: number | { kind: "absent" | "failed" }, label: string): string =>
  typeof section === "number" ? `${section} ${label}` : section.kind === "absent" ? "-" : "?";

type StatusReaders = {
  repo: typeof Repo.at;
  world: typeof World.resolve;
  board: (scope: Parameters<typeof Kanshi.of>[0]) => ReturnType<Kanshi["board"]>;
  counts: (
    scope: Parameters<typeof Kanshi.of>[0],
    options: Parameters<Kanshi["counts"]>[0],
  ) => ReturnType<Kanshi["counts"]>;
};

const defaultReaders: StatusReaders = {
  repo: Repo.at,
  world: World.resolve,
  board: (scope) => Kanshi.of(scope).board(),
  counts: (scope, options) => Kanshi.of(scope).counts(options),
};

async function resolveScope(
  cwd: string,
  readers: StatusReaders,
  gitPath?: string,
): Promise<Parameters<typeof Kanshi.of>[0]> {
  let repo: Repo | undefined;
  try {
    repo = gitPath === undefined ? await readers.repo(cwd) : await readers.repo(cwd, { gitPath });
  } catch (error) {
    if (!isKeiyakuError(error, "no-git-world")) throw error;
  }
  const world = await readers.world(repo === undefined ? { cwd } : { cwd, repositoryRoot: repo.root });
  return { world: world.root, ...(repo === undefined ? {} : { repo }) };
}

export function registerKeiyakuStatus(
  pi: ExtensionAPI,
  capture: (ctx: ExtensionContext) => KeiyakuFor,
  readers: StatusReaders = defaultReaders,
): void {
  let close: (() => void) | undefined;
  let refresh: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    close?.();
    close = undefined;
    refresh = undefined;
    if (ctx.mode !== "tui") return;
    const cwd = ctx.cwd;
    const caller = (async () => {
      const context = capture(ctx);
      return akumaCallerFromEnvironment(context.environment, context.identity?.owner);
    })().catch(() => null);
    const ui = ctx.ui;
    let live = true;
    let reading = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unknown = "aku ? · kei ? · debt ?";
    const show = (text: string | undefined): void => ui.setStatus("keiyaku", text);
    const sample = async (): Promise<string> => {
      const scope = await resolveScope(cwd, readers);
      const report = await readers.counts(scope, { akumaCaller: (await caller) ?? null });
      return `aku ${countValue(report.akuma, "running")} · kei ${countValue(report.contracts, "active")} · debt ${countValue(report.debts, "open")}`;
    };
    const request = (): void => {
      if (!live) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      void sample()
        .catch(() => unknown)
        .then((text) => {
          if (!live) return;
          show(text);
          reading = false;
          if (pending) {
            pending = false;
            request();
          } else {
            timer = setTimeout(request, 5_000);
            timer.unref();
          }
        });
    };
    close = () => {
      if (!live) return;
      live = false;
      if (timer !== undefined) clearTimeout(timer);
      show(undefined);
    };
    refresh = request;
    show(unknown);
    request();
  });
  pi.on("agent_settled", () => refresh?.());
  pi.on("session_shutdown", () => {
    close?.();
    close = undefined;
    refresh = undefined;
  });
  registerBoardCommand(pi, capture, readers);
}

function registerBoardCommand(
  pi: ExtensionAPI,
  capture: (ctx: ExtensionContext) => KeiyakuFor,
  readers: StatusReaders,
): void {
  pi.registerCommand("keiyaku", {
    description: "Open the Kanshi world status",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      let board: Board;
      let owner: string | undefined;
      try {
        const context = capture(ctx);
        owner = deliveryOwner(context.environment, context.identity?.owner);
        const scope = await resolveScope(context.cwd, readers, context.environment.KEIYAKU_GIT_PATH);
        board = await readers.board(scope);
      } catch {
        board = { error: "status unavailable" };
      }
      await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) => boardOverlay(board, tui, theme, done, owner === undefined ? {} : { owner }),
        { overlay: true, overlayOptions: { anchor: "center", width: "95%" } },
      );
    },
  });
}
