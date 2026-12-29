import { awaitValue } from "./_awaits.ts";
import type { BootedDaemon } from "./_harness.ts";

/* A program's end of a seat's inbox socket: one JSON line in, answers read out, on a real unix socket. */

/** One answer line, as parsed JSON of unknown fields: tests compare fields, never bytes. */
type Answer = Readonly<Record<string, unknown>>;

interface InboxSocket {
  /** Writes one request as a JSON line. */
  send(request: Answer): void;
  /** Every answer line read so far, in order. */
  heard(): readonly Answer[];
  /** A socket round trip without advancing a pending dispatch timer. */
  nextAnswer(): Promise<void>;
  /** What the answers for one message said, in order, by receipt. */
  receiptsOf(id: string): string[];
  hasEnded(): boolean;
  close(): void;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function parsed(line: string): Answer {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`the inbox answered a line that is not an object: ${line}`);
  }
  return Object.fromEntries(Object.entries(value));
}

/** Connects to a seat's inbox socket by its path. */
async function connectInbox(path: string): Promise<InboxSocket> {
  const answers: Answer[] = [];
  let pending = "";
  let next = Promise.withResolvers<void>();
  let hasEnded = false;
  const socket = await Bun.connect({
    unix: path,
    socket: {
      data: (_peer: Bun.Socket<undefined>, chunk: Uint8Array): void => {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          answers.push(parsed(line));
          next.resolve();
          next = Promise.withResolvers<void>();
        }
      },
      close: (): void => {
        hasEnded = true;
      },
      error: (): void => {
        hasEnded = true;
      },
    },
  });
  return {
    send: (request: Answer): void => {
      socket.write(encoder.encode(`${JSON.stringify({ v: 1, ...request })}\n`));
    },
    heard: (): readonly Answer[] => answers,
    nextAnswer: (): Promise<void> => next.promise,
    receiptsOf: (id: string): string[] =>
      answers.flatMap((answer) => {
        if (answer.id === id && typeof answer.receipt === "string") {
          return [answer.receipt];
        }
        return [];
      }),
    hasEnded: (): boolean => hasEnded,
    close: (): void => {
      socket.end();
    },
  };
}

/** Advances the daemon's clock until the socket has heard a final answer for the message, or an `entered` one. */
function untilReceipt(
  daemon: Pick<BootedDaemon, "host" | "root">,
  socket: InboxSocket,
  wanted: { readonly id: string; readonly receipt: string; readonly clockSliceMs?: number },
): Promise<true> {
  return awaitValue(
    daemon,
    (): true | undefined => {
      if (socket.receiptsOf(wanted.id).includes(wanted.receipt)) {
        return true;
      }
      return undefined;
    },
    { what: `${wanted.receipt} for ${wanted.id}`, clockSliceMs: wanted.clockSliceMs },
  );
}

export type { Answer, InboxSocket };
export { connectInbox, untilReceipt };
