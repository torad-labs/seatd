import { afterAll, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { runSeat } from "./seat-run.service.ts";

const TOKEN_LEN = 64;
const SHORT_ID_LEN = 8;
const TOKEN = "c".repeat(TOKEN_LEN);
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => Bun.spawn(["rm", "-rf", root]).exited));
});

function sendFrame(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

function replyToDaemonFrame(
  socket: Bun.Socket<undefined>,
  request: JsonObject,
  received: JsonObject[],
): void {
  if (typeof request.token === "string") {
    sendFrame(socket, {
      ok: true,
      result: {
        authenticated: true,
        protocolVersion: 1,
        capabilities: ["seat-lifecycle", "seat-groups", "work-label"],
        writeEnc: ["latin1", "base64"],
      },
    });
  } else if (request.verb === "start") {
    received.push(request);
    sendFrame(socket, {
      ok: true,
      result: { seat: "build-1", pid: 4242, token: TOKEN, wakeSent: false, warnings: [] },
    });
  }
}

async function startFakeSeatDaemon(): Promise<{
  readonly root: string;
  readonly received: JsonObject[];
  stop(): void;
}> {
  const suffix = crypto.randomUUID().slice(0, SHORT_ID_LEN);
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seat-launch-${suffix}`;
  await Bun.spawn(["mkdir", "-p", root]).exited;
  roots.push(root);
  await Bun.write(`${root}/host.token`, `${TOKEN}\n`);

  const received: JsonObject[] = [];
  const decoder = new FrameDecoder();
  const listener = Bun.listen({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            replyToDaemonFrame(socket, frame.payload, received);
          }
        }
      },
    },
  });

  return {
    root,
    received,
    stop: (): void => {
      listener.stop(true);
    },
  };
}

function testEnvironmentOf(): CliEnvironment {
  return {
    env: {},
    cwd: "/work/repo",
    isStdinTty: false,
    output: {
      out: (): void => undefined,
      err: (): void => undefined,
    },
    readStdin: (): Promise<string> => Promise.resolve(""),
  };
}

test("seat forwards --group, --work, --work-dir, --model, --effort, and repeatable --env to start", async () => {
  const daemon = await startFakeSeatDaemon();
  try {
    const code = await runSeat({
      argv: [
        "--root",
        daemon.root,
        "--name=build-1",
        "--group",
        "builders",
        "--work",
        "ux-cli",
        "--work-dir",
        "./packages/app",
        "--model=sonnet",
        "--effort",
        "high",
        "--env",
        "API_KEY=one",
        "-e",
        "MODE=fast",
        "--json",
        "claude",
        "--verbose",
      ],
      environment: testEnvironmentOf(),
    });

    expect(code).toBe(0);
    expect(daemon.received).toHaveLength(1);
    expect(daemon.received[0]?.args).toMatchObject({
      seat: "build-1",
      provider: "claude",
      workDir: "/work/repo/packages/app",
      group: "builders",
      work: "ux-cli",
      model: "sonnet",
      effort: "high",
      env: Object.fromEntries([
        ["API_KEY", "one"],
        ["MODE", "fast"],
      ]),
      extraArgs: ["--verbose"],
    });
  } finally {
    daemon.stop();
  }
});
