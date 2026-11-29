import { expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { runSeatd } from "./seatd-run.service.ts";

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const CALLER = Object.fromEntries([
  ["SEATD_SEAT_TOKEN", TOKEN],
  ["HOME", "/caller/home"],
  ["PATH", "/caller/bin"],
  ["CLAUDE_CODE_SESSION_ID", "parent"],
  ["CLAUDECODE", "1"],
]);
const STARTED_PID = 123;

interface RunOptions {
  readonly hasCreateOnly?: boolean;
  readonly hasConflict?: boolean;
}

function replyTo(request: JsonObject, received: JsonObject[], options: RunOptions): JsonValue {
  if (typeof request.token === "string") {
    const capabilities: string[] = [];
    if (options.hasCreateOnly === true) {
      capabilities.push("declare-if-absent");
    }
    return {
      ok: true,
      result: { authenticated: true, protocolVersion: 1, capabilities, writeEnc: ["base64"] },
    };
  }
  received.push(request);
  if (options.hasConflict === true) {
    return { ok: false, error: "DECLARATION_EXISTS", reason: "builder already has a declaration" };
  }
  return {
    ok: true,
    result: {
      seat: "builder",
      updated: false,
      pid: STARTED_PID,
      token: TOKEN,
      wakeSent: false,
      warnings: [],
    },
  };
}

function listen(path: string, options: RunOptions): { received: JsonObject[]; stop(): void } {
  const received: JsonObject[] = [];
  const decoder = new FrameDecoder();
  const server = Bun.listen({
    unix: path,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            const reply = encodeFrame(replyTo(frame.payload, received, options));
            if (reply.ok) {
              socket.write(reply.value);
            }
          }
        }
      },
    },
  });
  return { received, stop: () => server.stop(true) };
}

interface Run {
  readonly code: number;
  readonly out: readonly string[];
  readonly errors: readonly string[];
  readonly requests: readonly JsonObject[];
}

async function run(verb: string, flags: readonly string[], options: RunOptions = {}): Promise<Run> {
  const root = `/tmp/seatd-env-${crypto.randomUUID()}`;
  await Bun.write(`${root}/.created`, "");
  const daemon = listen(`${root}/seatd.sock`, options);
  const out: string[] = [];
  const errors: string[] = [];
  try {
    const code = await runSeatd({
      argv: [verb, "builder", "--provider", "claude", "--root", root, "--json", ...flags],
      environment: {
        env: CALLER,
        cwd: "/work",
        isStdinTty: false,
        readStdin: async () => "",
        output: {
          out: (line: string): void => {
            out.push(line);
          },
          err: (line: string): void => {
            errors.push(line);
          },
        },
      },
    });
    return { code, out, errors, requests: daemon.received };
  } finally {
    daemon.stop();
    await Bun.$`rm -rf ${root}`.quiet();
  }
}

test("create-only declare refuses an older daemon before sending a declaration", async () => {
  const result = await run("declare", ["--if-absent", "--env", "ONLY=sample"]);
  expect(result.code).toBe(EXIT_CODE.refused);
  expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: false, command: "declare" });
  expect(result.requests).toEqual([]);
});

test("create-only naming conflicts have a stable JSON error and refusal exit code", async () => {
  const result = await run("declare", ["--if-absent", "--env", "ONLY=sample"], {
    hasCreateOnly: true,
    hasConflict: true,
  });
  expect(result.code).toBe(EXIT_CODE.refused);
  expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
    ok: false,
    command: "declare",
    error: "DECLARATION_EXISTS",
  });
  expect(result.requests).toEqual([
    expect.objectContaining({ verb: "declare", args: expect.objectContaining({ ifAbsent: true }) }),
  ]);
});

for (const verb of ["declare", "start"]) {
  test(`${verb} --env sends selected values over the socket without parent session variables`, async () => {
    const result = await run(verb, [
      "--env",
      "HOME=/chosen",
      "--env",
      "PATH=/chosen/bin",
      "--env",
      "BOARD=sample",
    ]);
    expect(result.code).toBe(0);
    expect(result.errors).toEqual([]);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: true, command: verb });
    expect(result.requests).toEqual([
      expect.objectContaining({
        verb,
        args: expect.objectContaining({
          env: Object.fromEntries([
            ["HOME", "/chosen"],
            ["PATH", "/chosen/bin"],
            ["BOARD", "sample"],
          ]),
        }),
      }),
    ]);
  });

  test(`${verb} without --env retains existing caller-environment behavior`, async () => {
    const result = await run(verb, []);
    expect(result.code).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.requests).toEqual([
      expect.objectContaining({ verb, args: expect.objectContaining({ env: CALLER }) }),
    ]);
  });
}
