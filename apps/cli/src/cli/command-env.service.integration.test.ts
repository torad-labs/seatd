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

test("create-only reaches a naming conflict only if the daemon can honor the flag", async () => {
  const flags = ["--if-absent", "--env", "ONLY=sample", "--", "--env", "APP=argument"];
  const old = await run("declare", flags, { hasConflict: true });
  expect(old.code).toBe(EXIT_CODE.refused);
  expect(JSON.parse(old.out[0] ?? "{}")).toMatchObject({
    ok: false,
    command: "declare",
    error: "MALFORMED",
    reason: expect.stringContaining("declare-if-absent"),
  });
  expect(old.requests).toEqual([]);

  const result = await run("declare", flags, {
    hasCreateOnly: true,
    hasConflict: true,
  });
  expect(result.code).toBe(EXIT_CODE.refused);
  expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
    ok: false,
    command: "declare",
    error: "DECLARATION_EXISTS",
    reason: "builder already has a declaration",
  });
  expect(result.requests).toEqual([
    expect.objectContaining({
      verb: "declare",
      args: expect.objectContaining({
        ifAbsent: true,
        env: Object.fromEntries([["ONLY", "sample"]]),
        extraArgs: ["--env", "APP=argument"],
      }),
    }),
  ]);
});

const PAIRS = [
  ["PATH", "/chosen/bin:/usr/bin"],
  ["HOME", "/chosen/home"],
  ["EMPTY", ""],
  ["CLAUDE_CONFIG_DIR", "/config/head with spaces"],
  ["UNICODE", "ééé\nééé"],
  ["TEXT", "$HOME;$(echo hi)=text"],
  ["BOARD", "sample"],
  ["__proto__", "literal"],
] as const;

for (const verb of ["declare", "start"]) {
  test(`${verb} --env replaces the caller environment rather than merging with it`, async () => {
    const inherited = await run(verb, []);
    expect(inherited.code).toBe(0);
    expect(inherited.errors).toEqual([]);
    expect(inherited.requests).toEqual([
      expect.objectContaining({ verb, args: expect.objectContaining({ env: CALLER }) }),
    ]);
    const extraArgs = ["--env", "APP=argument"];
    const result = await run(verb, [
      "--env=EMPTY=x",
      "--env",
      "BOARD=first",
      ...PAIRS.flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      "--env=EMPTY=",
      "--",
      ...extraArgs,
    ]);
    expect(result.code).toBe(0);
    expect(result.errors).toEqual([]);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: true, command: verb });
    expect(result.requests).toEqual([
      expect.objectContaining({
        verb,
        args: expect.objectContaining({ env: Object.fromEntries(PAIRS), extraArgs }),
      }),
    ]);
  });
}
