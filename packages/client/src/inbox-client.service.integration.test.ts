import { afterAll, expect, test } from "bun:test";
import { INBOX_MAX_LINE_BYTES, readInboxLine } from "@seatd/protocol/inbox";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { listInboxPending, runInboxAction, sendInboxTurn } from "./inbox-client.service.ts";

/*
 * The inbox client against a stand-in daemon that, like the live one (34-seat-inbox.md section 4), keeps the
 * connection open after a refusal and after the client's half-close: every exchange must settle on the answer it
 * read, never on a close that does not come.
 */

const SHORT_ID_LEN = 8;
const HANG_GUARD_MS = 2000;
const LARGE_BODY_BYTES = 60_000;
const OVER_LIMIT_BODY_BYTES: number = INBOX_MAX_LINE_BYTES + 1;
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => Bun.spawn(["rm", "-rf", root]).exited));
});

type Respond = (request: ReturnType<typeof readInboxLine>, send: (answer: JsonObject) => void) => void;

async function standInDaemon(respond: Respond): Promise<{ readonly socketPath: string; stop(): void }> {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-inbox-client-${crypto.randomUUID().slice(0, SHORT_ID_LEN)}`;
  await Bun.spawn(["mkdir", "-p", root]).exited;
  roots.push(root);
  const socketPath = `${root}/builder.sock`;
  const carries = new WeakMap<Bun.Socket<undefined>, string>();
  const listener = Bun.listen({
    unix: socketPath,
    allowHalfOpen: true,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        const buffer = (carries.get(socket) ?? "") + new TextDecoder().decode(chunk);
        const lines = buffer.split("\n");
        const tail = lines.pop() ?? "";
        carries.set(socket, tail);
        for (const raw of lines) {
          if (raw.trim().length > 0) {
            respond(readInboxLine(raw), (answer) => {
              const written = socket.write(`${JSON.stringify(answer)}\n`);
              if (written < 0) {
                socket.terminate();
              }
            });
          }
        }
      },
      end(): void {
        // A live daemon closes only when the seat's socket goes: the client's FIN alone closes nothing.
      },
    },
  });
  return { socketPath, stop: (): void => listener.stop(true) };
}

async function settledWithin<T>(pending: Promise<T>): Promise<T | "hung"> {
  return await Promise.race([pending, Bun.sleep(HANG_GUARD_MS).then((): "hung" => "hung")]);
}

test("a send says a program wrote the message only when its caller does", async () => {
  const marks: (boolean | undefined)[] = [];
  const daemon = await standInDaemon((request, send) => {
    if (request.kind === "message") {
      marks.push(request.isProgram);
      send({ id: request.id, receipt: "accepted", ahead: 0 });
    }
  });
  try {
    const { socketPath } = daemon;
    await settledWithin(sendInboxTurn({ socketPath, id: "m1", text: "built", from: "ci", isProgram: true }));
    await settledWithin(sendInboxTurn({ socketPath, id: "m2", text: "hello" }));
    expect(marks).toEqual([true, undefined]);
  } finally {
    daemon.stop();
  }
});

test("a refused send fails at once with the daemon's reason", async () => {
  const daemon = await standInDaemon((request, send) => {
    if (request.kind === "message") {
      send({ id: request.id, receipt: "refused", reason: "trailing-backslash" });
    }
  });
  try {
    const sent = await settledWithin(
      sendInboxTurn({ socketPath: daemon.socketPath, id: "m1", text: "hello" }),
    );
    expect(sent).toMatchObject({ ok: false, error: { code: "REFUSED", reason: "trailing-backslash" } });
  } finally {
    daemon.stop();
  }
});

test("a refused now fails the send even though the message was accepted, and says it stays queued", async () => {
  const daemon = await standInDaemon((request, send) => {
    if (request.kind === "message") {
      send({ id: request.id, receipt: "accepted", ahead: 0 });
    } else if (request.kind === "now") {
      send({ now: request.id, receipt: "refused", reason: "draft-in-box" });
    }
  });
  try {
    const sent = await settledWithin(
      sendInboxTurn({ socketPath: daemon.socketPath, id: "m2", text: "go", isNow: true }),
    );
    expect(sent).toMatchObject({
      ok: false,
      error: { code: "REFUSED", reason: "now refused: draft-in-box (the message stays in the queue)" },
    });
  } finally {
    daemon.stop();
  }
});

test("a now refused already-entered is not a failure: the message already went", async () => {
  const daemon = await standInDaemon((request, send) => {
    if (request.kind === "message") {
      send({ id: request.id, receipt: "accepted", ahead: 0 });
    } else if (request.kind === "now") {
      send({ now: request.id, receipt: "refused", reason: "already-entered" });
    }
  });
  try {
    const sent = await settledWithin(
      sendInboxTurn({ socketPath: daemon.socketPath, id: "m3", text: "go", isNow: true }),
    );
    expect(sent).toMatchObject({ ok: true, value: { id: "m3", receipt: "accepted" } });
  } finally {
    daemon.stop();
  }
});

test("a refused now under --wait fails instead of waiting for the turn", async () => {
  const daemon = await standInDaemon((request, send) => {
    if (request.kind === "message") {
      send({ id: request.id, receipt: "accepted", ahead: 1 });
    } else if (request.kind === "now") {
      send({ now: request.id, receipt: "refused", reason: "question-open" });
    }
  });
  try {
    const sent = await settledWithin(
      sendInboxTurn({ socketPath: daemon.socketPath, id: "m4", text: "go", isNow: true, isWaiting: true }),
    );
    expect(sent).toMatchObject({ ok: false, error: { code: "REFUSED" } });
  } finally {
    daemon.stop();
  }
});

test("refused pending and refused actions fail at once", async () => {
  const daemon = await standInDaemon((request, send) => {
    if (request.kind === "pending") {
      send({ pending: true, receipt: "refused", reason: "seat-gone" });
    } else if (request.kind === "cancel") {
      send({ cancel: request.id, receipt: "refused", reason: "unknown-id" });
    }
  });
  try {
    const pending = await settledWithin(listInboxPending(daemon.socketPath));
    expect(pending).toMatchObject({ ok: false, error: { code: "REFUSED", reason: "seat-gone" } });
    const cancelled = await settledWithin(runInboxAction(daemon.socketPath, { cancel: "m9" }));
    expect(cancelled).toMatchObject({ ok: false, error: { code: "REFUSED", reason: "unknown-id" } });
  } finally {
    daemon.stop();
  }
});

test("a large send near INBOX_MAX_LINE_BYTES arrives intact over a real unix socket without truncation", async () => {
  const largeBody = "b".repeat(LARGE_BODY_BYTES);
  let receivedText = "";
  const daemon = await standInDaemon((request, send) => {
    if (request.kind === "message") {
      receivedText = request.text;
      send({ id: request.id, receipt: "accepted", ahead: 0 });
    }
  });
  try {
    const sent = await settledWithin(
      sendInboxTurn({ socketPath: daemon.socketPath, id: "m-large", text: largeBody }),
    );
    expect(sent).toMatchObject({ ok: true, value: { id: "m-large", receipt: "accepted" } });
    expect(receivedText).toBe(largeBody);
  } finally {
    daemon.stop();
  }
});

test("a send exceeding INBOX_MAX_LINE_BYTES fails cleanly with PROTOCOL before writing", async () => {
  let receivedRequests = 0;
  const daemon = await standInDaemon((_request, send) => {
    receivedRequests += 1;
    send({ receipt: "accepted", ahead: 0 });
  });
  try {
    const sent = await settledWithin(
      sendInboxTurn({
        socketPath: daemon.socketPath,
        id: "m-too-large",
        text: "x".repeat(OVER_LIMIT_BODY_BYTES),
      }),
    );
    expect(sent).toMatchObject({ ok: false, error: { code: "PROTOCOL" } });
    expect(receivedRequests).toBe(0);
  } finally {
    daemon.stop();
  }
});
