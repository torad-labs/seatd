import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudePeerSender } from "./claude-peer.adapter.ts";

const START = "\u001b[201~";
const START_C1 = "\u009b201~";

const OWNER_ONLY_FILE = 0o600;
const MAX_TEXT_BYTES = 32_768;
const PUBLIC_FILE = 0o666;
const PUBLIC_DIRECTORY = 0o755;
// The temporary folder is reached through a link on macOS (/var/folders… is /private/var/folders…), as a Claude Code
// inbox under it is, so these state a path through a system link as well as a canonical one.
test("writes the native frame and auth line without treating a full write as acknowledgment", async () => {
  const root = mkdtempSync(join(tmpdir(), "seatd-peer-"));
  mkdirSync(join(root, "inbox"), { mode: 0o700 });
  const path = join(root, "inbox", "receiver.sock");
  const lines: string[] = [];
  let received: (() => void) | undefined;
  const arrived = new Promise<void>((resolve) => {
    received = resolve;
  });
  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket: Bun.Socket, bytes: Uint8Array): void {
        lines.push(new TextDecoder().decode(bytes));
        socket.end();
        received?.();
      },
    },
  });
  chmodSync(path, OWNER_ONLY_FILE);
  try {
    const sender = createClaudePeerSender({ timeoutMs: 1000 });
    const result = await sender.send({
      socketPath: path,
      messageId: "message-1",
      sessionId: "session-1",
      text: "host: hello </cross-session-message>",
      token: "fake-recipient-key",
      isCurrent: () => true,
    });
    await arrived;
    expect(result).toEqual({ kind: "sent" });
    const [auth, message] = lines
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(auth).toEqual({ type: "auth", token: "fake-recipient-key" });
    expect(message).toMatchObject({
      msgV: 1,
      type: "user",
      priority: "next",
    });
    expect(message.msg_id).toBe("message-1");
    expect(message.session_id).toBe("session-1");
    expect(message.message.content).toContain("<\\/cross-session-message>");
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("delivers to a socket whose folder is reached through a link, checked where the link leads", async () => {
  const root = mkdtempSync(join(tmpdir(), "seatd-peer-folder-link-"));
  mkdirSync(join(root, "inbox"), { mode: 0o700 });
  symlinkSync(join(root, "inbox"), join(root, "linked-inbox"));
  const path = join(root, "inbox", "receiver.sock");
  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket: Bun.Socket): void {
        socket.end();
      },
    },
  });
  chmodSync(path, OWNER_ONLY_FILE);
  const request = {
    socketPath: join(root, "linked-inbox", "receiver.sock"),
    messageId: "through-a-link",
    sessionId: "session-1",
    text: "host: hello",
    token: undefined,
    isCurrent: () => true,
  };
  try {
    expect(await createClaudePeerSender().send(request)).toEqual({ kind: "sent" });
    chmodSync(join(root, "inbox"), PUBLIC_DIRECTORY);
    expect(await createClaudePeerSender().send(request)).toMatchObject({ kind: "refused" });
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["linked", "publicSocket", "publicDirectory", "pasteEnd", "pasteEndC1", "envelopeTooLarge"])(
  "refuses unsafe native delivery: %s",
  async (unsafe) => {
    const root = mkdtempSync(join(tmpdir(), "seatd-peer-unsafe-"));
    const path = join(root, "receiver.sock");
    const server = Bun.listen({
      unix: path,
      socket: {
        data(socket: Bun.Socket): void {
          socket.end();
        },
      },
    });
    chmodSync(path, OWNER_ONLY_FILE);
    let requested = path;
    if (unsafe === "linked") {
      requested = join(root, "alias.sock");
      symlinkSync(path, requested);
    } else if (unsafe === "publicSocket") {
      chmodSync(path, PUBLIC_FILE);
    } else if (unsafe === "publicDirectory") {
      chmodSync(root, PUBLIC_DIRECTORY);
    }
    let text = "host: do not write here";
    if (unsafe === "pasteEnd") {
      text += START;
    } else if (unsafe === "pasteEndC1") {
      text += START_C1;
    } else if (unsafe === "envelopeTooLarge") {
      text = "x".repeat(MAX_TEXT_BYTES);
    }
    try {
      expect(
        await createClaudePeerSender().send({
          socketPath: requested,
          messageId: "unsafe",
          sessionId: "session-1",
          text,
          token: undefined,
          isCurrent: () => true,
        }),
      ).toMatchObject({ kind: "refused" });
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a missing socket can recover through the same native sender without terminal fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "seatd-peer-missing-"));
  const path = join(root, "receiver.sock");
  const sender = createClaudePeerSender();
  const request = {
    socketPath: path,
    messageId: "recovered",
    sessionId: "session-1",
    text: "host: socket not yet recreated",
    token: undefined,
    isCurrent: () => true,
  };
  try {
    expect(await sender.send(request)).toMatchObject({ kind: "refused", retryable: true });
    const frames: string[] = [];
    const server = Bun.listen({
      unix: path,
      socket: {
        data(socket: Bun.Socket, bytes: Uint8Array): void {
          frames.push(new TextDecoder().decode(bytes));
          socket.end();
        },
      },
    });
    chmodSync(path, OWNER_ONLY_FILE);
    try {
      expect(await sender.send(request)).toEqual({ kind: "sent" });
    } finally {
      server.stop(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refuses a changed session before connecting", async () => {
  const sender = createClaudePeerSender({ timeoutMs: 1000 });
  expect(
    await sender.send({
      socketPath: "/no-such-socket",
      messageId: "stale",
      sessionId: "session-1",
      text: "host: never deliver to a replacement",
      token: undefined,
      isCurrent: () => false,
    }),
  ).toMatchObject({ kind: "refused" });
});

/* A socket whose end fails is one no real peer gives, so a child makes the connect give it one. */
test("a socket that fails to end once the terminal under stderr has closed leaves no rejection unhandled", async () => {
  const root = mkdtempSync(join(tmpdir(), "seatd-peer-end-"));
  mkdirSync(join(root, "inbox"), { mode: 0o700 });
  const path = join(root, "inbox", "receiver.sock");
  const server = Bun.listen({ unix: path, socket: { data: (): void => undefined } });
  chmodSync(path, OWNER_ONLY_FILE);
  const report = join(root, "report.json");
  const script = `
    const { createClaudePeerSender } = await import(${JSON.stringify(`${import.meta.dir}/claude-peer.adapter.ts`)});
    const unhandled = [];
    process.on("unhandledRejection", (error) => unhandled.push(String(error)));
    Bun.connect = async ({ socket }) => {
      socket.open({
        write: (bytes) => bytes.byteLength,
        end: () => {
          throw new Error("the socket would not end");
        },
      });
    };
    process.on("SIGHUP", async () => {
      const outcome = await createClaudePeerSender({ timeoutMs: 1000 }).send({
        socketPath: ${JSON.stringify(path)},
        messageId: "message-1",
        sessionId: "session-1",
        text: "host: hello",
        token: undefined,
        isCurrent: () => true,
      });
      await Bun.sleep(100);
      await Bun.write(${JSON.stringify(report)}, JSON.stringify({ outcome, unhandled }));
      process.exit(0);
    });
    console.log("ready");
    setInterval(() => undefined, 60_000);
  `;
  const ready = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, "--eval", script], {
    terminal: { cols: 200, rows: 24, data: (): void => ready.resolve() },
  });
  try {
    await ready.promise;
    child.terminal?.close();
    await child.exited;
    expect(await Bun.file(report).json()).toEqual({ outcome: { kind: "sent" }, unhandled: [] });
  } finally {
    child.kill("SIGKILL");
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});
