import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { encodePipeEvent, type PipeEvent } from "@seatd/protocol/pipe-events";

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const PRIVATE_DIR = 0o700;
const SHARED_DIR = 0o755;
const LATE_SEQ = 5;
const EXIT_FAILED = 1;
const EXIT_LATE = 3;

interface Served extends Disposable {
  readonly root: string;
  readonly directory: string;
  finish(): void;
}

/** Stands in for a launcher: a socket that sends `bytes` to whoever connects, and ends the stream
 * when told to, as a launcher does only once its program is done. */
function serve(mode: number, bytes: Uint8Array): Served {
  const root = realpathSync(mkdtempSync("/tmp/pipe-trust-"));
  const directory = `${root}/run`;
  mkdirSync(directory, { mode: PRIVATE_DIR });
  const readers = new Set<Bun.Socket>();
  const listener = Bun.listen({
    unix: `${directory}/events.sock`,
    socket: {
      open(socket: Bun.Socket): void {
        readers.add(socket);
        socket.write(bytes);
      },
      data(socket: Bun.Socket): void {
        socket.terminate();
      },
      close(socket: Bun.Socket): void {
        readers.delete(socket);
      },
    },
  });
  chmodSync(directory, mode);
  return {
    root,
    directory,
    finish(): void {
      for (const socket of readers) {
        socket.end();
      }
    },
    [Symbol.dispose](): void {
      listener.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function closedLine(seq: number): Uint8Array {
  const event: PipeEvent = { v: 1, run: crypto.randomUUID(), seq, at: Date.now(), kind: "closed", code: 0 };
  const encoded = encodePipeEvent(event);
  if (!encoded.ok) {
    throw new Error("the fixture event did not encode");
  }
  return encoded.value;
}

interface Seen {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the subscriber to its end. The stand-in ends its stream once the subscriber has printed
 * something; a subscriber that prints nothing ends on its own. */
async function subscribe(directory: string, served: Served): Promise<Seen> {
  const reader = Bun.spawn([process.execPath, ENTRY, "--subscribe", directory], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(reader.stderr).text();
  const decoder = new TextDecoder();
  let stdout = "";
  for await (const chunk of reader.stdout) {
    stdout += decoder.decode(chunk, { stream: true });
    served.finish();
  }
  return { code: await reader.exited, stdout, stderr: await stderr };
}

test("a subscriber reads a whole stream from this user's private directory", async () => {
  const line = closedLine(1);
  using served = serve(PRIVATE_DIR, line);
  const seen = await subscribe(served.directory, served);
  expect(seen).toEqual({ code: 0, stdout: new TextDecoder().decode(line), stderr: "" });
});

test("a subscriber refuses a directory that other users can enter, and prints none of its stream", async () => {
  using served = serve(SHARED_DIR, closedLine(1));
  const seen = await subscribe(served.directory, served);
  expect(seen.stdout).toBe("");
  expect(seen.stderr).toContain("belong to this user alone");
  expect(seen.code).toBe(EXIT_FAILED);
});

test("a subscriber refuses a directory reached through a symbolic link", async () => {
  using served = serve(PRIVATE_DIR, closedLine(1));
  const link = `${served.root}/link`;
  symlinkSync(served.directory, link);
  const seen = await subscribe(link, served);
  expect(seen.stdout).toBe("");
  expect(seen.code).toBe(EXIT_FAILED);
});

test("an invalid stream ends the subscriber with status 1 and none of it is printed", async () => {
  using served = serve(PRIVATE_DIR, new TextEncoder().encode("not an event\n"));
  const seen = await subscribe(served.directory, served);
  expect(seen.stdout).toBe("");
  expect(seen.code).toBe(EXIT_FAILED);
});

test("a stream joined after its first events ends the subscriber with status 3", async () => {
  const line = closedLine(LATE_SEQ);
  using served = serve(PRIVATE_DIR, line);
  const seen = await subscribe(served.directory, served);
  expect(seen.stdout).toBe(new TextDecoder().decode(line));
  expect(seen.code).toBe(EXIT_LATE);
});
