import { afterAll, expect, test } from "bun:test";
import { readInboxLine } from "@seatd/protocol/inbox";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { listInboxPending, runInboxAction, sendInboxTurn } from "./inbox-client.service.ts";

/*
 * The inbox client against a stand-in daemon that, like the live one (34-seat-inbox.md section 4), keeps the
 * connection open after a refusal and after the client's half-close: every exchange must settle on the answer it
 * read, never on a close that does not come.
 */

const SHORT_ID_LEN = 8;
const HANG_GUARD_MS = 2000;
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
  const listener = Bun.listen({
    unix: socketPath,
    allowHalfOpen: true,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const raw of new TextDecoder().decode(chunk).split("\n")) {
          if (raw.trim().length > 0) {
            respond(readInboxLine(raw), (answer) => socket.write(`${JSON.stringify(answer)}\n`));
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
