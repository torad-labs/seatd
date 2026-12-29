import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import type { Terminal } from "@xterm/xterm";
import { createUnixSocketListener } from "#adapters/unix-socket/socket-listener.adapter.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createServer, parseSocketPath } from "#server/daemon-server.service.ts";
import { createFakeTerminal, type FakeTerminal, until } from "../../../../cli/src/session/_fake-terminal.ts";
import { runAttachSession } from "../../../../cli/src/session/attach-session.service.ts";
import { printed, type SeatProcess, type World } from "./_connection-world.ts";

const GRID = { cols: 80, rows: 24 };
const FEEDBACK_LIMIT = 6;

interface FocusCli {
  readonly tty: FakeTerminal;
  render(): Promise<void>;
  stop(): Promise<void>;
}

async function attachClient(world: World, socketPath: string, seat: SeatName): Promise<SeatdClient> {
  const opened = await createSeatdClient({ socketPath, token: world.features.hostToken() });
  if (!opened.ok) {
    throw new Error(opened.error.reason);
  }
  const client = opened.value;
  const attached = await client.attach({ seat, viewport: GRID, shouldRestoreInputModes: true });
  if (!attached.ok) {
    client.close();
    throw new Error(attached.error.reason);
  }
  return client;
}

async function removeSocketFile(socketPath: string): Promise<void> {
  try {
    await Bun.file(socketPath).delete();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

/** The real native attach session and Unix socket, with xterm at the external TTY edge. */
async function focusCli(world: World, seat: SeatName, terminal: Terminal): Promise<FocusCli> {
  const socketPath = `/tmp/seatd-focus-${crypto.randomUUID()}.sock`;
  const path = parseSocketPath(socketPath);
  if (!path.ok) {
    throw new Error("invalid focus fixture socket path");
  }
  const server = createServer({
    listener: createUnixSocketListener(),
    features: world.features.ports,
    clock: world.clock,
    logger: createMemoryLogger(),
  });
  const bound = await server.listen(path.value);
  if (!bound.ok) {
    throw new Error(bound.error.reason);
  }
  let client: SeatdClient;
  try {
    client = await attachClient(world, socketPath, seat);
  } catch (error) {
    await server.close();
    await removeSocketFile(socketPath);
    throw error;
  }
  return runningCli({ server, client, socketPath, seat, terminal });
}

function runningCli(options: {
  readonly server: ReturnType<typeof createServer>;
  readonly client: SeatdClient;
  readonly socketPath: string;
  readonly seat: SeatName;
  readonly terminal: Terminal;
}): FocusCli {
  const tty = createFakeTerminal();
  const listener = options.terminal.onData((bytes) => tty.type(bytes));
  const ending = runAttachSession({
    seat: options.seat,
    client: options.client,
    tty,
    prefixChar: "\u0001",
    isViewport: true,
    writeEncodings: ["latin1", "base64"],
    isSafeRender: false,
  });
  let rendered = 0;
  return {
    tty,
    async render(): Promise<void> {
      await until(() => tty.written.length > rendered, "the native client's next paint");
      while (rendered < tty.written.length) {
        const bytes = tty.written[rendered] ?? "";
        rendered += 1;
        await new Promise<void>((resolve) => options.terminal.write(bytes, resolve));
      }
    },
    async stop(): Promise<void> {
      listener.dispose();
      tty.signal();
      options.client.close();
      await ending;
      await options.server.close();
      await removeSocketFile(options.socketPath);
    },
  };
}

/** A real application can redraw on focus; stop after a bound so a feedback regression fails finitely. */
async function reactToFocus(process: SeatProcess, cli: FocusCli, reports: readonly string[]): Promise<void> {
  let reacted = 0;
  for (let turn = 0; turn < FEEDBACK_LIMIT; turn += 1) {
    await until(() => process.written.length >= reports.length, "the native client's focus write");
    if (reacted === process.written.length) {
      return;
    }
    reacted = process.written.length;
    await printed(process, `\rnative focus reaction ${turn}`);
    await cli.render();
  }
}

export type { FocusCli };
export { focusCli, reactToFocus };
