import { callModelTool } from "../mcp/call.js";
import { isKeiyakuError } from "../errors.js";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Kanshi } from "../kanshi/index.js";
import { Repo } from "../library/repo.js";
import { World } from "../world.js";
import { akumaCallerFromEnvironment } from "../library/keiyaku-identity.js";
import type { KeiyakuFor } from "../library/keiyaku.js";

function lineForWidth(value: string, width: number): string {
  const clean = value.replaceAll(/[\u0000-\u001f\u007f]/gu, " ");
  return clean.length <= width ? clean : `${clean.slice(0, Math.max(0, width - 1))}…`;
}

function overlay(lines: readonly string[], theme: Theme, done: () => void) {
  return {
    invalidate(): void {},
    handleInput(data: string): void {
      if (data === "\u001b" || data === "q" || data === "Q" || data === "\r") done();
    },
    render(width: number): string[] {
      const inner = Math.max(1, Math.min(100, width - 2));
      const border = theme.fg("border", "+");
      const rule = theme.fg("border", "-".repeat(inner));
      return [
        `${border}${rule}${border}`,
        `${theme.fg("border", "|")}${lineForWidth("Keiyaku", inner).padEnd(inner)}${theme.fg("border", "|")}`,
        `${theme.fg("border", "|")}${" ".repeat(inner)}${theme.fg("border", "|")}`,
        ...lines.map(
          (line) => `${theme.fg("border", "|")}${lineForWidth(line, inner).padEnd(inner)}${theme.fg("border", "|")}`,
        ),
        `${theme.fg("border", "|")}${" ".repeat(inner)}${theme.fg("border", "|")}`,
        `${theme.fg("border", "|")}${lineForWidth("esc/q/enter close", inner).padEnd(inner)}${theme.fg("border", "|")}`,
        `${border}${rule}${border}`,
      ];
    },
  };
}

const countValue = (section: number | { kind: "absent" | "failed" }): string =>
  typeof section === "number" ? String(section) : section.kind === "absent" ? "-" : "?";

type StatusReaders = {
  repo: typeof Repo.at;
  world: typeof World.resolve;
  counts: (
    scope: Parameters<typeof Kanshi.of>[0],
    options: Parameters<Kanshi["counts"]>[0],
  ) => ReturnType<Kanshi["counts"]>;
};

const defaultReaders: StatusReaders = {
  repo: Repo.at,
  world: World.resolve,
  counts: (scope, options) => Kanshi.of(scope).counts(options),
};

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
      let repo: Repo | undefined;
      try {
        repo = await readers.repo(cwd);
      } catch (error) {
        if (!isKeiyakuError(error, "no-git-world")) throw error;
      }
      const world = await readers.world(repo === undefined ? { cwd } : { cwd, repositoryRoot: repo.root });
      const report = await readers.counts(
        { world: world.root, ...(repo === undefined ? {} : { repo }) },
        { akumaCaller: (await caller) ?? null },
      );
      return `aku ${countValue(report.akuma)} · kei ${countValue(report.contracts)} · debt ${countValue(report.debts)}`;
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
  registerBoardCommand(pi, capture);
}

function registerBoardCommand(pi: ExtensionAPI, capture: (ctx: ExtensionContext) => KeiyakuFor): void {
  pi.registerCommand("keiyaku", {
    description: "Open the Kanshi world status",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      let body: string[];
      try {
        const result = await callModelTool("kanshi", {}, capture(ctx));
        body = result.content.flatMap(({ text }) => text.trimEnd().split("\n"));
      } catch {
        body = ["status unavailable"];
      }
      await ctx.ui.custom<void>((_tui, theme, _keybindings, done) => overlay(body, theme, done), {
        overlay: true,
        overlayOptions: { anchor: "center", width: 100, maxHeight: 40 },
      });
    },
  });
}
