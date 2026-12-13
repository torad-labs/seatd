import { expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Environment, OutWrite } from "../cli/cli-environment.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { isolated, newRoot, TOKEN, TOKEN_LENGTH } from "./_attach-run-fixtures.ts";

const WATCH_MS = 25_000;
const HELLO: JsonObject = {
  ok: true,
  result: { authenticated: true, protocolVersion: 1, capabilities: [FLEET_CAPABILITY], writeEnc: ["latin1"] },
};
const DENIED = { ok: false, error: "PRINCIPAL_DENIED", reason: "not a fleet manager" };
type Snapshot = JsonObject & { readonly cursor: string };

const FIRST: Snapshot = { cursor: "old:1", isReset: false, seats: [], tasks: [], events: [] };
const RESET: Snapshot = { ...FIRST, cursor: "new:0", isReset: true };
const CHANGED: Snapshot = {
  ...FIRST,
  cursor: "new:2",
  events: [
    { seq: 1, kind: "assign", id: "build", at: 1 },
    { seq: 2, kind: "work", id: "build", at: 2 },
  ],
};

type Answer = JsonObject | "disconnect" | "hold";

function send(socket: Bun.Socket<FrameDecoder>, reply: JsonObject): void {
  const encoded = encodeFrame(reply);
  if (!encoded.ok || socket.write(encoded.value) !== encoded.value.byteLength) {
    throw new Error("could not send test reply");
  }
}

function serve(root: string, answer: (request: JsonObject) => Answer): () => void {
  const server = Bun.listen<FrameDecoder>({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<FrameDecoder>): void {
        socket.data = new FrameDecoder();
      },
      data(socket: Bun.Socket<FrameDecoder>, chunk: Uint8Array): void {
        for (const frame of socket.data.push(chunk).frames) {
          if (frame.kind !== "payload" || !isJsonObjectValue(frame.payload)) {
            throw new Error("expected a wire request");
          }
          const reply = answer(frame.payload);
          if (reply === "disconnect") {
            socket.end();
            return;
          }
          if (reply === "hold") {
            return;
          }
          send(socket, reply);
        }
      },
    },
  });
  return (): void => server.stop(true);
}

function isWatch(request: JsonObject, after: string): boolean {
  return (
    request.verb === "fleet" &&
    isJsonObjectValue(request.args) &&
    request.args.action === "watch" &&
    request.args.after === after &&
    request.args.timeoutMs === WATCH_MS
  );
}

async function follow(
  root: string,
  options: {
    readonly env: Environment;
    readonly flags: readonly string[];
    write?(line: string): Promise<OutWrite>;
  },
): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSeatd({
    argv: ["fleet", "watch", ...options.flags, "--follow", "--root", root],
    environment: {
      cwd: root,
      env: options.env,
      isStdinTty: false,
      output: {
        out: (line: string): number => out.push(line),
        err: (line: string): number => err.push(line),
        writeOut(line: string): Promise<OutWrite> {
          out.push(line);
          return options.write?.(line) ?? Promise.resolve("written");
        },
      },
      readStdin: () => Promise.resolve(""),
    },
  });
  return { code, out, err };
}

function afterRestart(request: JsonObject): JsonObject {
  if (isWatch(request, FIRST.cursor)) {
    return { ok: true, result: RESET };
  }
  if (isWatch(request, RESET.cursor)) {
    return { ok: true, result: CHANGED };
  }
  return DENIED;
}

test(
  "a restart resumes the last printed cursor on the same root with its new host token, then follows the reset",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const path = `${root}/host.token`;
    const rotated = "b".repeat(TOKEN_LENGTH);
    await Bun.write(path, TOKEN);
    let activeToken = TOKEN;
    cleanups.push(
      serve(root, (request) => {
        if (request.token === activeToken) {
          return HELLO;
        }
        if (activeToken === rotated) {
          return afterRestart(request);
        }
        if (isWatch(request, FIRST.cursor)) {
          activeToken = rotated;
          return "disconnect";
        }
        if (
          request.verb === "fleet" &&
          isJsonObjectValue(request.args) &&
          request.args.action === "snapshot"
        ) {
          return { ok: true, result: FIRST };
        }
        return DENIED;
      }),
    );
    const result = await follow(root, {
      env: Object.fromEntries([["SEATD_ROOT", `${root}/not-the-selected-fleet`]]),
      flags: ["--json"],
      async write(line: string): Promise<OutWrite> {
        if (line.includes(FIRST.cursor)) {
          await Bun.write(path, rotated);
        }
        if (line.includes(CHANGED.cursor)) {
          return "closed";
        }
        return "written";
      },
    });
    expect(result.code).toBe(EXIT_CODE.ok);
    expect(result.out.map((line) => JSON.parse(line))).toEqual(
      [FIRST, RESET, CHANGED].map((snapshot) => ({ ok: true, command: "fleet", result: snapshot })),
    );
    expect(result.err.join(" ")).toContain("reconnecting");
    expect(result.err.join(" ")).not.toContain(rotated);
  }),
);

test(
  "an explicit cursor starts with a watch, shows a reset, and stops on a real refusal",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    cleanups.push(
      serve(root, (request) => {
        if (request.token === TOKEN) {
          return HELLO;
        }
        if (isWatch(request, FIRST.cursor)) {
          return { ok: true, result: RESET };
        }
        return DENIED;
      }),
    );
    const result = await follow(root, {
      env: Object.fromEntries([["TORAD_SEAT_TOKEN", TOKEN]]),
      flags: [FIRST.cursor],
    });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.out.join(" ")).toContain("Cursor reset");
    expect(result.out).toContain("cursor new:0");
    expect(result.err.join(" ")).toContain(DENIED.reason);
  }),
);

test(
  "a malformed snapshot ends the watch without printing a successful frame or reconnecting",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    cleanups.push(
      serve(root, (request) => {
        if (request.token === TOKEN) {
          return HELLO;
        }
        return { ok: true, result: { ...FIRST, cursor: false } };
      }),
    );
    const result = await follow(root, {
      env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
      flags: ["--json"],
    });
    expect(result.code).not.toBe(EXIT_CODE.ok);
    expect(result.out.map((line) => JSON.parse(line))).toMatchObject([{ ok: false }]);
    expect(result.err.join(" ")).not.toContain("reconnecting");
  }),
);

test(
  "losing a seat credential cannot resume the stream as the host",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    await Bun.write(`${root}/host.token`, "c".repeat(TOKEN_LENGTH));
    const variable = "SEATD_SEAT_TOKEN";
    const env: Record<string, string | undefined> = { [variable]: TOKEN };
    cleanups.push(
      serve(root, (request) => {
        if (request.token === TOKEN) {
          return HELLO;
        }
        if (isWatch(request, FIRST.cursor)) {
          env[variable] = undefined;
          return "disconnect";
        }
        return DENIED;
      }),
    );
    const result = await follow(root, { env, flags: [FIRST.cursor, "--json"] });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.out.map((line) => JSON.parse(line))).toMatchObject([
      {
        ok: false,
        error: "PRINCIPAL_DENIED",
        reason: "cannot resume fleet watch with different credential sources",
      },
    ]);
  }),
);

test(
  "an interrupt ends an outstanding long poll without waiting for a fleet event",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const held = Promise.withResolvers<void>();
    cleanups.push(
      serve(root, (request) => {
        if (request.token === TOKEN) {
          return HELLO;
        }
        if (isWatch(request, FIRST.cursor)) {
          held.resolve();
          return "hold";
        }
        return DENIED;
      }),
    );
    const entry = Bun.fileURLToPath(new URL("../cli/seatd-entry.ts", import.meta.url));
    const child = Bun.spawn(
      [process.execPath, entry, "fleet", "watch", FIRST.cursor, "--follow", "--root", root],
      {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      await Promise.race([held.promise, child.exited]);
      child.kill("SIGINT");
      expect(await child.exited).toBe(EXIT_CODE.ok);
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      if (child.exitCode === null) {
        child.kill();
      }
    }
  }),
);
