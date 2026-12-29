import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { openPipeEventServer } from "./pipe-events.adapter.ts";

/* An events server in a folder of its own, and an observer that says what it was sent. */

/** The first line a launcher publishes. */
const STARTED = '{"kind":"started","child":1,"pid":42}\n';

interface Fixture extends Disposable {
  readonly root: string;
  readonly directory: string;
  readonly path: string;
  readonly server: ReturnType<typeof openPipeEventServer>;
}

function fixture(): Fixture {
  const root = realpathSync(mkdtempSync("/tmp/pipe-events-"));
  const directory = `${root}/run`;
  const server = openPipeEventServer(directory);
  return {
    root,
    directory,
    path: `${directory}/events.sock`,
    server,
    [Symbol.dispose](): void {
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

interface Observer extends Disposable {
  readonly socket: Bun.Socket;
  readonly hasEof: boolean;
  read(length: number): Promise<string>;
  rest(): Promise<string>;
}

/** Wait for actual bytes or EOF; connect alone does not establish that the listener accepted us. */
async function observe(path: string): Promise<Observer> {
  const decoder = new TextDecoder();
  const closed = Promise.withResolvers<void>();
  let changed = Promise.withResolvers<void>();
  let received = "";
  let isClosed = false;
  let hasEof = false;
  const socket = await Bun.connect({
    unix: path,
    socket: {
      data(_socket: Bun.Socket, chunk: Uint8Array): void {
        received += decoder.decode(chunk, { stream: true });
        changed.resolve();
        changed = Promise.withResolvers<void>();
      },
      end(peer: Bun.Socket): void {
        hasEof = true;
        peer.end();
      },
      close(): void {
        received += decoder.decode();
        isClosed = true;
        changed.resolve();
        closed.resolve();
      },
      error(peer: Bun.Socket): void {
        peer.terminate();
      },
    },
  });
  const canRead = (length: number): boolean => isClosed || received.length >= length;
  return {
    socket,
    get hasEof(): boolean {
      return hasEof;
    },
    async read(length: number): Promise<string> {
      while (!canRead(length)) {
        await changed.promise;
      }
      const prefix = received.slice(0, length);
      received = received.slice(length);
      return prefix;
    },
    async rest(): Promise<string> {
      await closed.promise;
      return received;
    },
    [Symbol.dispose](): void {
      socket.terminate();
    },
  };
}

export type { Observer };
export { fixture, observe, STARTED };
