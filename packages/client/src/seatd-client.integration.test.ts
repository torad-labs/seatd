import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  connectTo,
  frameWriterOf,
  HELLO,
  startFakeDaemon,
  TOKEN,
  temporarySocketPath,
} from "./_fake-daemon.ts";
import { createSeatdClient } from "./seatd-client.ts";

/**
 * The client's handshake against a real unix socket and a daemon that speaks protocol 1 by hand: the
 * token goes first, the hello comes back, and a daemon that is slow or refuses is told so.
 */

/** How long a daemon holds the token before it answers, when it answers after the handshake's time ran out. */
const LATE_ANSWER_MS = 300;

/**
 * A daemon that accepts the connection and holds the token: it answers after `answerAfterMs`.
 * It records when the client hangs up, so a test can see the connection was let go.
 */
function startHoldingDaemon(answerAfterMs: number): {
  readonly socketPath: string;
  /** Resolves when the client hangs up, with whether the hello had been sent by then. */
  readonly hungUp: Promise<{ readonly hasAnswered: boolean }>;
  stop(): void;
} {
  const socketPath = temporarySocketPath("holding");
  let hasAnswered = false;
  let noteHangUp: (state: { readonly hasAnswered: boolean }) => void = () => undefined;
  const hungUp = new Promise<{ readonly hasAnswered: boolean }>((resolve) => {
    noteHangUp = resolve;
  });
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>): void {
        setTimeout(() => {
          hasAnswered = true;
          frameWriterOf((bytes: Uint8Array): void => {
            socket.write(bytes);
          })(HELLO);
        }, answerAfterMs);
      },
      close(): void {
        noteHangUp({ hasAnswered });
      },
    },
  });
  return { socketPath, hungUp, stop: () => server.stop(true) };
}

describe("the handshake", () => {
  test("the token goes first and the hello comes back", async () => {
    const seen: JsonObject[] = [];
    const capabilities = [
      "attach-event-diverged",
      "attach-stream",
      "viewport-attach",
      "write-enc",
      "something-newer",
    ];
    const daemon = startFakeDaemon((frame, send) => {
      seen.push(frame);
      if (typeof frame.token === "string") {
        send({
          ok: true,
          result: {
            authenticated: true,
            protocolVersion: 1,
            capabilities,
            writeEnc: ["latin1", "base64"],
          },
        });
      }
    });
    const client = await connectTo(daemon);

    expect(seen[0]).toEqual({ token: TOKEN });
    expect(client.hello).toEqual({
      isAuthenticated: true,
      protocolVersion: 1,
      capabilities,
      writeEncodings: ["latin1", "base64"],
    });
    expect(client.isOpen).toBe(true);
    expect(client.hasCapability("write-enc")).toBe(true);
    expect(client.hasCapability("probe-notes")).toBe(false);
    expect(client.hasCapability("something-newer")).toBe(true);

    client.close();
    daemon.stop();
  });
});

describe("the handshake's refusals", () => {
  test("a refused token comes back as a refusal rather than an unusable client", async () => {
    const daemon = startFakeDaemon((_frame, send) => {
      send({ ok: false, error: "PRINCIPAL_DENIED", reason: "invalid or missing token" });
    });

    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    expect(opened).toEqual({
      ok: false,
      error: { kind: "refused", error: "PRINCIPAL_DENIED", reason: "invalid or missing token" },
    });

    daemon.stop();
  });

  test("a socket that is not there is a transport failure", async () => {
    const opened = await createSeatdClient({
      socketPath: temporarySocketPath("absent"),
      token: TOKEN,
    });
    expect(opened.ok).toBe(false);
    if (opened.ok) {
      throw new Error("connecting to an absent socket should not succeed");
    }
    expect(opened.error.kind).toBe("transport");
  });

  test("a hello that claims another protocol version is refused", async () => {
    const daemon = startFakeDaemon((_frame, send) => {
      send({ ok: true, result: { authenticated: true, protocolVersion: 2, capabilities: [] } });
    });

    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    expect(opened).toEqual({
      ok: false,
      error: {
        kind: "protocol",
        reason: "unsupported protocol version: 2",
        hello: { kind: "otherVersion", protocolVersion: 2 },
      },
    });

    daemon.stop();
  });

  test("a hello with no protocol version is not seatd's, and says so", async () => {
    const daemon = startFakeDaemon((_frame, send) => {
      send({ ok: true, result: { authenticated: true, capabilities: [] } });
    });

    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    expect(opened).toEqual({
      ok: false,
      error: { kind: "protocol", reason: "reply has no protocolVersion", hello: { kind: "notSeatd" } },
    });

    daemon.stop();
  });
});

describe("the handshake's time", () => {
  test("a late hello finds the socket closed, but a longer deadline lets the same daemon connect", async () => {
    const daemon = startHoldingDaemon(LATE_ANSWER_MS);

    const opened = await createSeatdClient({
      socketPath: daemon.socketPath,
      token: TOKEN,
      handshakeTimeoutMs: 50,
    });
    expect(opened).toEqual({
      ok: false,
      error: { kind: "transport", reason: "seatd did not answer the handshake within 0.05 s" },
    });
    expect(await daemon.hungUp).toEqual({ hasAnswered: false });

    const retried = await createSeatdClient({
      socketPath: daemon.socketPath,
      token: TOKEN,
      handshakeTimeoutMs: 2000,
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok) {
      throw new Error("a daemon that answers in time should be connected to");
    }
    expect(retried.value.hello.protocolVersion).toBe(1);
    retried.value.close();

    daemon.stop();
  });
});
