import type * as AcpSdk from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import type { StdioProcess } from "../../../runtime/proc/stdio.js";
import type { AttemptCustody } from "../../provider.js";

export type AcpModule = typeof import("@agentclientprotocol/sdk");

export function loadAcp(): Promise<AcpModule> {
  return import("@agentclientprotocol/sdk");
}

export function acpDiagnostic(acp: AcpModule, error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error instanceof acp.RequestError) || error.data === undefined) return error.message;
  let data: string;
  try {
    data = typeof error.data === "string" ? error.data : JSON.stringify(error.data);
  } catch {
    data = String(error.data);
  }
  return data.length === 0 ? `${error.message} [${error.code}]` : `${error.message} [${error.code}]: ${data}`;
}

export function ownAcpTransport(
  acp: AcpModule,
  child: StdioProcess,
  custody: AttemptCustody,
  hooks: {
    stop?(diagnostic: string): void;
    cancel?(): Promise<void> | undefined;
    beforeClose?(): Promise<void>;
  },
) {
  let retainRetirement!: (operation: Promise<void>) => void;
  const retired = new Promise<void>((resolve) => {
    retainRetirement = resolve;
  });
  let connection: AcpSdk.ClientConnection | undefined;
  let closing: Promise<void> | undefined;
  let forcing: Promise<void> | undefined;
  let cancelling: Promise<void> | undefined;
  const beforeClose = () => hooks.beforeClose?.() ?? Promise.resolve();
  const close = (force: boolean): Promise<void> => {
    if (force) forcing ??= Promise.resolve().then(() => child.close(true));
    if (closing === undefined) {
      closing = (forcing ?? beforeClose().then(() => child.endInputAndDrain())).finally(async () => {
        connection?.close();
        await connection?.closed;
      });
      retainRetirement(closing);
    }
    return force ? Promise.all([closing, forcing]).then(() => undefined) : closing;
  };
  custody.own({
    async abort() {
      try {
        await (cancelling = hooks.cancel?.());
      } finally {
        hooks.stop?.("ACP turn cancelled");
        if (closing === undefined && hooks.beforeClose) await beforeClose();
        await close(true);
      }
    },
    forceDispose() {
      hooks.stop?.("ACP turn force-disposed");
      return close(true);
    },
    closed: retired.finally(async () => {
      await child.exited;
      await Promise.all([forcing, cancelling]);
    }),
  });
  return {
    connect(
      onUpdate: (notification: AcpSdk.SessionNotification) => void,
      setup?: (client: AcpSdk.ClientApp) => void,
    ): AcpSdk.ClientContext {
      const client = acp
        .client({ name: "keiyaku" })
        .onNotification(acp.methods.client.session.update, ({ params }) => onUpdate(params));
      setup?.(client);
      connection = client.connect(
        acp.ndJsonStream(
          Writable.toWeb(child.input) as WritableStream<Uint8Array>,
          Readable.toWeb(child.output) as ReadableStream<Uint8Array>,
        ),
      );
      return connection.agent;
    },
    close,
  };
}
