import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { buildScopedEventFrame, type ScopedEventFrameInput } from "@seatd/protocol/frame-builders";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { SUBSCRIBE_EVENTS_CAPABILITY } from "@seatd/protocol/verb-subscribe-events";
import type { OutWrite } from "../cli/cli-environment.types.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const OK_EXIT = 0;
const USAGE_EXIT = 2;
const REFUSED_EXIT = 4;
const WORKER_PID = 101;

function makeRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-sub-events-cli.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  return made.stdout.toString().trim();
}

function removeRoot(root: string): void {
  Bun.spawnSync(["rm", "-rf", "--", root]);
}

function sendFrame(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

interface ScopedScenario {
  readonly root: string;
  readonly capabilities: readonly string[];
  readonly events: readonly ScopedEventFrameInput[];
  readonly isHangingUp: boolean;
}

function answerScoped(
  socket: Bun.Socket<undefined>,
  req: JsonObject,
  scenario: ScopedScenario,
  requests: JsonObject[],
): void {
  if (typeof req.token === "string") {
    sendFrame(socket, {
      ok: true,
      result: {
        authenticated: true,
        protocolVersion: 1,
        capabilities: [...scenario.capabilities],
        writeEnc: ["latin1", "base64"],
      },
    });
    return;
  }
  requests.push(req);
  if (req.verb !== "subscribeEvents" || !isJsonObjectValue(req.args)) {
    return;
  }
  const { scope, group } = req.args;
  if (scope === "group" && typeof group === "string") {
    sendFrame(socket, { ok: true, result: { subscribed: true, scope: "group", group } });
  } else {
    sendFrame(socket, { ok: true, result: { subscribed: true, scope: "all" } });
  }
  for (const event of scenario.events) {
    sendFrame(socket, buildScopedEventFrame(event));
  }
  if (scenario.isHangingUp) {
    socket.end();
  }
}

function startScopedDaemon(scenario: ScopedScenario): {
  readonly requests: JsonObject[];
  stop(): void;
} {
  const decoder = new FrameDecoder();
  const requests: JsonObject[] = [];
  const server = Bun.listen({
    unix: `${scenario.root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            answerScoped(socket, frame.payload, scenario, requests);
          }
        }
      },
    },
  });
  return {
    requests,
    stop(): void {
      server.stop(true);
    },
  };
}

async function runCli(input: {
  readonly argv: readonly string[];
  readonly stdinEnds?: Promise<void>;
  readonly readerLeavesAt?: number;
  /** Called with the count of lines printed, after each one. */
  onLine?(printed: number): void;
}): Promise<{ readonly code: number; readonly out: readonly string[]; readonly err: readonly string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const take = (line: string): OutWrite => {
    out.push(line);
    input.onLine?.(out.length);
    if (out.length === input.readerLeavesAt) {
      return "closed";
    }
    return "written";
  };
  const code = await runSeatd({
    argv: input.argv,
    environment: {
      env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
      cwd: "/",
      isStdinTty: false,
      output: {
        out: (line: string): void => {
          take(line);
        },
        err: (line: string): void => {
          err.push(line);
        },
        writeOut: (line: string): Promise<OutWrite> => Promise.resolve(take(line)),
      },
      readStdin: async () => {
        await input.stdinEnds;
        return "";
      },
    },
  });
  return { code, out, err };
}

const SAMPLE_GROUP_EVENTS: readonly ScopedEventFrameInput[] = [
  {
    kind: "spawned",
    seat: "worker-1",
    group: "workers",
    pid: WORKER_PID,
    io: "pty",
    activity: "working",
    seq: 1,
  },
  {
    kind: "activity",
    seat: "worker-1",
    group: "workers",
    pid: WORKER_PID,
    io: "pty",
    activity: "idle",
    seq: 2,
  },
  {
    kind: "exit",
    seat: "worker-1",
    group: "workers",
    pid: WORKER_PID,
    io: "pty",
    activity: "dead",
    exitCode: 0,
    signal: null,
    seq: 3,
  },
];

describe("seatd subscribe --group / --all streaming", () => {
  test("streams group-scoped NDJSON events and exits 0 when stdin closes under --until-stdin-closes", async () => {
    const root = makeRoot();
    const stdinGate = Promise.withResolvers<void>();
    const daemon = startScopedDaemon({
      root,
      capabilities: [SUBSCRIBE_EVENTS_CAPABILITY],
      events: SAMPLE_GROUP_EVENTS,
      isHangingUp: false,
    });
    try {
      const running = runCli({
        argv: ["subscribe", "--group", "workers", "--until-stdin-closes", "--json", "--root", root],
        stdinEnds: stdinGate.promise,
        // The reply to the subscription and a line for each event: only then does standard input end.
        onLine: (printed: number): void => {
          if (printed === SAMPLE_GROUP_EVENTS.length + 1) {
            stdinGate.resolve();
          }
        },
      });
      const result = await running;
      expect(result.code).toBe(OK_EXIT);
      expect(daemon.requests).toEqual([
        { verb: "subscribeEvents", args: { scope: "group", group: "workers" } },
      ]);
      const lines = result.out.map((line) => JSON.parse(line));
      expect(lines).toEqual([
        { ok: true, command: "subscribe", result: { subscribed: true, scope: "group", group: "workers" } },
        {
          event: "spawned",
          seat: "worker-1",
          group: "workers",
          pid: WORKER_PID,
          io: "pty",
          activity: "working",
          seq: 1,
        },
        {
          event: "activity",
          seat: "worker-1",
          group: "workers",
          pid: WORKER_PID,
          io: "pty",
          activity: "idle",
          seq: 2,
        },
        {
          event: "exit",
          seat: "worker-1",
          group: "workers",
          pid: WORKER_PID,
          io: "pty",
          activity: "dead",
          exitCode: 0,
          signal: null,
          seq: 3,
        },
      ]);
    } finally {
      daemon.stop();
      removeRoot(root);
    }
  });
});

describe("seatd subscribe --group / --all refusals", () => {
  test("refuses cleanly with BACKEND_DENIED against an older daemon without subscribe-events", async () => {
    const root = makeRoot();
    const daemon = startScopedDaemon({ root, capabilities: [], events: [], isHangingUp: false });
    try {
      const result = await runCli({ argv: ["subscribe", "--all", "--json", "--root", root] });
      expect(result.code).toBe(REFUSED_EXIT);
      expect(daemon.requests).toEqual([]);
      expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
        ok: false,
        command: "subscribe",
        error: "BACKEND_DENIED",
      });
    } finally {
      daemon.stop();
      removeRoot(root);
    }
  });

  test("rejects conflicting flag combinations with exit 2", async () => {
    const conflicting = [
      ["subscribe", "worker-1", "--group", "workers", "--json"],
      ["subscribe", "worker-1", "--all", "--json"],
      ["subscribe", "--group", "workers", "--all", "--json"],
    ];
    for (const argv of conflicting) {
      const result = await runCli({ argv });
      expect(result.code).toBe(USAGE_EXIT);
    }
  });
});
