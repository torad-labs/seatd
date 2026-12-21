import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import { publish } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";

const ENTRY = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
type Gap = "launch" | "assign" | "action";

// Each link carries one authenticated managed request. Forward the wire unchanged
// except for the successful reply at the selected boundary. Neither side sees a
// fake daemon, and no part of the success can reach the coordinator before SIGKILL.
function relay(
  front: Bun.Socket,
  path: string,
  { gap, held }: { gap: Gap; held: PromiseWithResolvers<void> },
): { write(bytes: Uint8Array): void; close(): void } {
  const requests = new FrameDecoder();
  const replies = new FrameDecoder();
  let withholding = false;
  const backend = Bun.connect({
    unix: path,
    socket: {
      data(_socket: Bun.Socket, bytes: Uint8Array): void {
        if (!withholding) {
          if (front.write(bytes) !== bytes.length) {
            held.reject(new Error("short reply write"));
          }
          return;
        }
        for (const frame of replies.push(bytes).frames) {
          if (frame.kind !== "payload" || !isJsonObjectValue(frame.payload) || frame.payload.ok !== true) {
            held.reject(new Error(`expected successful ${gap} before crash`));
          } else {
            held.resolve();
          }
        }
      },
      error(_socket: Bun.Socket, error: Error): void {
        held.reject(error);
      },
    },
  });
  return {
    write(bytes: Uint8Array): void {
      for (const frame of requests.push(bytes).frames) {
        if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
          const { verb, args } = frame.payload;
          withholding = verb === "managedPipe" && isJsonObjectValue(args) && args.op === gap;
        }
      }
      const copy = Uint8Array.from(bytes);
      void backend.then((socket) => {
        if (socket.write(copy) !== copy.length) {
          held.reject(new Error("short request write"));
        }
      }, held.reject);
    },
    close(): void {
      void backend.then((socket) => socket.terminate(), held.reject);
    },
  };
}

async function crash(root: string, daemon: string, gap: Gap): Promise<void> {
  const held = Promise.withResolvers<void>();
  const links = new Map<Bun.Socket, ReturnType<typeof relay>>();
  const listener = Bun.listen({
    unix: `${root}/seatd.sock`,
    socket: {
      open(socket: Bun.Socket): void {
        links.set(socket, relay(socket, `${daemon}/seatd.sock`, { gap, held }));
      },
      data(socket: Bun.Socket, bytes: Uint8Array): void {
        links.get(socket)?.write(bytes);
      },
      close(socket: Bun.Socket): void {
        links.get(socket)?.close();
        links.delete(socket);
      },
      error(_socket: Bun.Socket, error: Error): void {
        held.reject(error);
      },
    },
  });
  const child = Bun.spawn([process.execPath, ENTRY, "--root", root], {
    env: {},
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    await Promise.race([
      held.promise,
      child.exited.then(async () => {
        throw new Error(`coordinator stopped before ${gap}: ${await new Response(child.stderr).text()}`);
      }),
    ]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await child.exited;
    listener.stop(true);
    for (const link of links.values()) {
      link.close();
    }
  }
  if (child.signalCode !== "SIGKILL") {
    throw new Error(`coordinator survived ${gap} interruption`);
  }
}

export interface Interruption {
  gap: Gap;
  accepted: number;
  effects: number;
  state: string | undefined;
  isLaunched: boolean;
  isAssigned: boolean;
}

export async function interruptDispatch(
  root: string,
  daemon: string,
  { runId }: { runId: string },
): Promise<Interruption[]> {
  const evidence: Interruption[] = [];
  publish(`${root}/host.token`, await Bun.file(`${daemon}/host.token`).text());
  for (const gap of ["launch", "assign", "action"] as const) {
    await crash(root, daemon, gap);
    using reopened = new WorkflowStore(`${root}/workflows.sqlite`);
    const run = reopened.read(runId);
    const [effect] = run.effects;
    evidence.push({
      gap,
      accepted: run.accepted.length,
      effects: run.effects.length,
      state: effect?.state,
      isLaunched: effect?.isLaunched === true,
      isAssigned: effect?.fleetAttempt !== undefined,
    });
  }
  return evidence;
}
