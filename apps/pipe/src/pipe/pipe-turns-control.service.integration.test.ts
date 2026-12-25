import { expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { Result } from "@seatd/protocol/protocol-result";
import { launch, PLAN } from "./_pipe-meter-scene.ts";
import { inScene, type Scene, SEAT, until } from "./_pipe-scene.ts";
import { createPipeControl } from "./pipe-control.service.ts";
import { createRelay } from "./pipe-relay.service.ts";
import type { Relay } from "./pipe-relay.types.ts";
import type { Registration } from "./pipe-run.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";
import { carryTurns } from "./pipe-turns.service.ts";

/*
 * A pipe seat's asks for lines against a stand-in seatd that hands control commands over on them: the launcher says
 * what it can do on each ask, runs the command it is handed, and reports how it ended at once on the registration
 * connection, or on its next ask when that connection cannot take the report.
 */

const SET_MODEL_COMMAND = { id: "c-1", kind: "pipeSetModel", model: "claude-sonnet-4-6" };
const INIT = '{"type":"system","subtype":"init","session_id":"program-session"}';
const WHOLE_LAUNCH_MS = 30_000;
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

function registrationOf(root: string, client: SeatdClient | undefined): Registration {
  return {
    plan: { seat: SEAT, token: "tok", argv: [], env: {}, scope: undefined },
    executable: "/opt/claude",
    args: [],
    group: undefined,
    root,
    hostSession: undefined,
    client,
    pid: 1,
    isDone: false,
    isOutageSaid: false,
    hasReplaced: false,
  };
}

/** A stream the test writes into, line by line, until it closes it. */
function openStream(): {
  readonly stream: ReadableStream<Uint8Array>;
  say(line: string): void;
  close(): void;
} {
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      source = controller;
    },
  });
  return {
    stream,
    say: (line: string): void => source?.enqueue(ENCODER.encode(`${line}\n`)),
    close: (): void => source?.close(),
  };
}

/** The program's input behind a relay whose caller has said its first line, and the program's output as it reads. */
async function program(): Promise<{
  readonly relay: Relay;
  readonly input: string[];
  readonly output: ReturnType<typeof openStream>;
  readonly stdout: ReturnType<typeof createStdoutRelay>;
  end(): Promise<void>;
}> {
  const input: string[] = [];
  const relay = createRelay({
    write: (bytes: Uint8Array): void => {
      input.push(DECODER.decode(bytes));
    },
    end: (): void => undefined,
  });
  const caller = openStream();
  const pumping = relay.pump(caller.stream);
  caller.say("first");
  await until(() => relay.hasFirstLine(), "the caller's first line reached the program");
  const output = openStream();
  const stdout = createStdoutRelay(() => undefined);
  const reading = stdout.attach(output.stream);
  return {
    relay,
    input,
    output,
    stdout,
    end: async (): Promise<void> => {
      caller.close();
      output.close();
      await Promise.all([pumping, reading]);
    },
  };
}

async function connected(scene: Scene): Promise<SeatdClient> {
  const made: Result<SeatdClient, string> = await scene.deps.connect(scene.daemon.root);
  if (!made.ok) {
    throw new Error("the stand-in daemon refused a connection");
  }
  return made.value;
}

test("a registration refused during reconnect backoff never asks the returning daemon for a turn", async () => {
  await inScene({}, async (scene) => {
    const { daemon, deps, lines } = scene;
    const seat = await program();
    const registration = registrationOf(daemon.root, undefined);
    const backoff = Promise.withResolvers<void>();
    let socketRoot = `${daemon.root}/missing`;
    const stop = carryTurns(
      {
        ...deps,
        connect: () => deps.connect(socketRoot),
        sleep: () => {
          backoff.resolve();
          socketRoot = daemon.root;
          registration.isRefused = true;
          return Promise.resolve();
        },
      },
      {
        registration,
        relay: seat.relay,
        program: { childId: () => "child-1", cancelScope: () => undefined },
      },
    );
    try {
      await backoff.promise;
      // A round trip on a new connection proves that the daemon really is available again.
      const probe = await connected(scene);
      probe.close();
      expect(daemon.sent("pipeInput")).toEqual([]);
      expect(lines).toEqual([]);
    } finally {
      stop();
      await seat.end();
    }
  });
});

test("to a seatd with pipe-control: says what it can do, runs what it is handed, reports on the registration connection", async () => {
  await inScene(
    { pipeInput: [{ ok: true, result: { control: SET_MODEL_COMMAND } }], hasPipeControl: true },
    async (scene) => {
      const seat = await program();
      const client = await connected(scene);
      const stop = carryTurns(scene.deps, {
        registration: registrationOf(scene.daemon.root, client),
        relay: seat.relay,
        program: { childId: () => "child-1", cancelScope: () => undefined },
        pipeControl: createPipeControl({ relay: seat.relay, stdout: seat.stdout, uuid: () => "u1" }),
      });
      await until(
        () => seat.input.some((line) => line.includes("seatd-pipe-set-model-u1")),
        "set_model sent",
      );
      seat.output.say(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            ...Object.fromEntries([["request_id", "seatd-pipe-set-model-u1"]]),
          },
        }),
      );
      await until(
        () => scene.daemon.requests("pipeInput").some((asked) => asked.args.isControlReport === true),
        "the outcome reported",
      );
      stop();
      client.close();
      await seat.end();

      const [firstAsk] = scene.daemon.requests("pipeInput");
      const report = scene.daemon.requests("pipeInput").find((asked) => asked.args.isControlReport === true);
      expect(firstAsk?.args.capabilities).toEqual(["pipe-set-model", "pipe-set-effort", "stop-task"]);
      expect(report?.args.controlResult).toMatchObject({ id: "c-1", ok: true, via: "pipe" });
      expect(report?.connection).not.toBe(firstAsk?.connection);
    },
  );
});

test("to a seatd with pipe-control: an outcome the registration connection cannot take goes on the next ask", async () => {
  await inScene(
    {
      pipeInput: [{ ok: true, result: { control: { id: "c-2", kind: "answerQuestion", deny: true } } }],
      hasPipeControl: true,
    },
    async (scene) => {
      const seat = await program();
      const stop = carryTurns(scene.deps, {
        registration: registrationOf(scene.daemon.root, undefined),
        relay: seat.relay,
        program: { childId: () => "child-1", cancelScope: () => undefined },
        pipeControl: createPipeControl({ relay: seat.relay, stdout: seat.stdout }),
      });
      await until(() => scene.daemon.sent("pipeInput").length >= 2, "the ask after the command");
      scene.daemon.offer({ ok: true, result: {} });
      await until(
        () => scene.daemon.sent("pipeInput").some((asked) => asked.controlResult !== undefined),
        "the outcome carried on an ask",
      );
      stop();
      await seat.end();

      const carried = scene.daemon.sent("pipeInput").find((asked) => asked.controlResult !== undefined);
      expect(carried?.controlResult).toMatchObject({ id: "c-2", ok: false });
      expect(carried).not.toHaveProperty("isControlReport");
    },
  );
});

/** What the launcher's held ask named under a daemon that does or does not offer the news, and how it ended. */
async function heldAskOf(hasChildSeatNews: boolean): Promise<{ capabilities: unknown; code: number }> {
  const seen: { capabilities: unknown; code: number } = { capabilities: undefined, code: -1 };
  const script = { pipeSpawn: PLAN, hasPipeControl: true, hasChildSeatNews, pipeInput: [] };
  await inScene(script, async (scene) => {
    const { daemon, host } = scene;
    const { finish } = launch(scene);
    await until(() => host.started.length > 0, "the program started");
    host.started[0]?.say(INIT);
    await until(() => daemon.hasHeldAsk(), "the launcher asks for lines");
    seen.capabilities = daemon.sent("pipeInput").at(-1)?.capabilities;
    seen.code = await finish();
  });
  return seen;
}

test(
  "the launcher asks for news of the seats its program starts only of a daemon that offers it",
  async () => {
    const offered = await heldAskOf(true);
    const notOffered = await heldAskOf(false);
    expect(offered.code).toBe(0);
    expect(notOffered.code).toBe(0);
    expect(offered.capabilities).toContain("child-seats-changed");
    expect(notOffered.capabilities ?? []).not.toContain("child-seats-changed");
  },
  WHOLE_LAUNCH_MS,
);
