import { PROGRAM_PREFACE } from "@seatd/protocol/limits";
import type { ProgramJsonObject } from "./program-client.types.ts";
import { encodeProgramMessage, ProgramMessageReader } from "./program-frames.policy.ts";

const ID_SLICE = 12;

interface FakeWorkflowServer {
  readonly socketPath: string;
  readonly requests: ProgramJsonObject[];
  stop(): Promise<void>;
}

type ServerResponder = (request: ProgramJsonObject) => ProgramJsonObject | "disconnect" | "hang";

function isRecord(value: unknown): value is ProgramJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeAll(socket: Bun.Socket, bytes: Uint8Array): void {
  let pending = bytes;
  while (pending.byteLength > 0) {
    const written = socket.write(pending);
    if (written <= 0) {
      socket.terminate();
      return;
    }
    pending = pending.subarray(written);
  }
}

function startFakeWorkflowServer(responder: ServerResponder): FakeWorkflowServer {
  const socketPath = `/tmp/seatd-wf-client-${crypto.randomUUID().slice(0, ID_SLICE)}.sock`;
  const requests: ProgramJsonObject[] = [];
  const selected = new WeakSet<Bun.Socket>();
  const readers = new Map<Bun.Socket, ProgramMessageReader>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(socket: Bun.Socket): void {
        readers.set(socket, new ProgramMessageReader());
      },
      data(socket: Bun.Socket, bytes: Uint8Array): void {
        const reader = readers.get(socket);
        let chunk = bytes;
        if (!selected.has(socket)) {
          if (bytes[0] !== PROGRAM_PREFACE) {
            socket.terminate();
            return;
          }
          selected.add(socket);
          chunk = bytes.subarray(1);
        }
        const message = reader?.read(chunk);
        if (!isRecord(message)) {
          return;
        }
        requests.push(message);
        const result = responder(message);
        if (result === "disconnect") {
          socket.terminate();
          return;
        }
        if (result === "hang") {
          return;
        }
        writeAll(socket, encodeProgramMessage(result));
        socket.end();
      },
      close(socket: Bun.Socket): void {
        readers.delete(socket);
      },
      error(socket: Bun.Socket): void {
        readers.delete(socket);
        socket.terminate();
      },
    },
  });
  return {
    socketPath,
    requests,
    async stop(): Promise<void> {
      server.stop(true);
      try {
        await Bun.file(socketPath).unlink();
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    },
  };
}

export { startFakeWorkflowServer };
