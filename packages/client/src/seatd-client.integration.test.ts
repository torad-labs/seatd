import { describe, expect, test } from "bun:test";
import type { BuiltIdentity } from "@seatd/protocol/build-identity";
import { buildHelloFrame } from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  connectTo,
  frameWriterOf,
  HELLO,
  startFakeDaemon,
  TOKEN,
  temporarySocketPath,
  withHello,
} from "./_fake-daemon.ts";
import { createSeatdClient } from "./seatd-client.ts";

/**
 * The client's handshake against a real unix socket and a daemon that speaks protocol 1 by hand: the
 * token goes first, the hello comes back, and a daemon that is slow or refuses is told so.
 */

/** How long a daemon holds the token before it answers, when it answers after the handshake's time ran out. */
const LATE_ANSWER_MS = 300;

/** How long a daemon holds the token before it answers, when it answers well inside the handshake's time. */
const PROMPT_ANSWER_MS = 20;

/**
 * A daemon that accepts the connection and holds the token: it answers after `answerAfterMs`, or never.
 * It records when the client hangs up, so a test can see the connection was let go.
 */
function startHoldingDaemon(answerAfterMs: number | undefined): {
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
        if (answerAfterMs === undefined) {
          return;
        }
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
  test("the token goes first and the hello of a daemon that names no build comes back, naming none", async () => {
    const seen: JsonObject[] = [];
    const daemon = startFakeDaemon((frame, send) => {
      seen.push(frame);
      if (typeof frame.token === "string") {
        send(HELLO);
      }
    });
    const client = await connectTo(daemon);

    expect(seen[0]).toEqual({ token: TOKEN });
    expect(client.hello).toEqual({
      isAuthenticated: true,
      protocolVersion: 1,
      capabilities: ["attach-event-diverged", "attach-stream", "viewport-attach", "write-enc"],
      writeEncodings: ["latin1", "base64"],
      build: undefined,
      holderBuild: undefined,
    });
    expect(client.isOpen).toBe(true);

    client.close();
    daemon.stop();
  });

  test("a capability the daemon advertised is reported, and one it did not is not", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    expect(client.hasCapability("write-enc")).toBe(true);
    expect(client.hasCapability("probe-notes")).toBe(false);

    client.close();
    daemon.stop();
  });

  test("a capability this build has never heard of still reaches the caller", async () => {
    const daemon = startFakeDaemon((frame, send) => {
      if (typeof frame.token !== "string") {
        return;
      }
      send({
        ok: true,
        result: {
          authenticated: true,
          protocolVersion: 1,
          capabilities: ["write-enc", "something-newer"],
          writeEnc: ["latin1"],
        },
      });
    });
    const client = await connectTo(daemon);

    expect(client.hello.capabilities).toEqual(["write-enc", "something-newer"]);
    expect(client.hasCapability("something-newer")).toBe(true);

    client.close();
    daemon.stop();
  });
});

describe("a daemon of a newer build", () => {
  test("a daemon that names its build and its holder's is heard naming both", async () => {
    const built: BuiltIdentity = {
      kind: "built",
      version: "0.2.0",
      commit: "a054e54",
      dirty: true,
      bun: "1.4.5",
      id: "one",
    };
    const daemon = startFakeDaemon((frame, send) => {
      if (typeof frame.token === "string") {
        send(buildHelloFrame({ daemon: built, holder: null }));
      }
    });
    const client = await connectTo(daemon);

    expect(client.hello.build).toEqual(built);
    expect(client.hello.holderBuild).toBeNull();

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
  test("a daemon that never answers the token fails the handshake once its time runs out, and is hung up on", async () => {
    const daemon = startHoldingDaemon(undefined);

    const opened = await createSeatdClient({
      socketPath: daemon.socketPath,
      token: TOKEN,
      handshakeTimeoutMs: 50,
    });
    expect(opened).toEqual({
      ok: false,
      error: { kind: "transport", reason: "seatd did not answer the handshake within 0.05 s" },
    });
    await daemon.hungUp;

    daemon.stop();
  });

  test("a daemon that answers too late finds the connection already closed, so its hello is read by nothing", async () => {
    const daemon = startHoldingDaemon(LATE_ANSWER_MS);

    const opened = await createSeatdClient({
      socketPath: daemon.socketPath,
      token: TOKEN,
      handshakeTimeoutMs: 30,
    });
    expect(opened.ok).toBe(false);
    expect(await daemon.hungUp).toEqual({ hasAnswered: false });

    daemon.stop();
  });

  test("a daemon that answers in time is not cut off by the bound", async () => {
    const daemon = startHoldingDaemon(PROMPT_ANSWER_MS);

    const opened = await createSeatdClient({
      socketPath: daemon.socketPath,
      token: TOKEN,
      handshakeTimeoutMs: 2000,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) {
      throw new Error("a daemon that answers in time should be connected to");
    }
    expect(opened.value.hello.protocolVersion).toBe(1);
    opened.value.close();

    daemon.stop();
  });
});
