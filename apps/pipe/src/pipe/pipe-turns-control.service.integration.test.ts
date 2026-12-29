import { expect, test } from "bun:test";
import { openOutput } from "./_pipe-desktop.ts";
import { launch, PLAN } from "./_pipe-meter-scene.ts";
import { connected, inScene, localRegistration, until } from "./_pipe-scene.ts";
import { createPipeControl } from "./pipe-control.service.ts";
import { createRelay } from "./pipe-relay.service.ts";
import type { Relay } from "./pipe-relay.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";
import { carryTurns } from "./pipe-turns.service.ts";

/*
 * A pipe seat's asks for lines against a stand-in seatd that hands control commands over on them: the launcher says
 * what it can do on each ask, runs the command it is handed, and reports how it ended at once on the registration
 * connection, or on its next ask when that connection cannot take the report.
 */

const STOP_TASK_COMMAND = { id: "c-1", kind: "stopTask", task: "b1d5ag194" };
const INIT = '{"type":"system","subtype":"init","session_id":"program-session"}';
const WHOLE_LAUNCH_MS = 30_000;
const DECODER = new TextDecoder();

/** The program's input behind a relay whose caller has said its first line, and the program's output as it reads. */
async function program(): Promise<{
  readonly relay: Relay;
  readonly input: string[];
  readonly output: ReturnType<typeof openOutput>;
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
  const caller = openOutput();
  const pumping = relay.pump(caller.output);
  caller.say("first");
  await until(() => relay.hasFirstLine(), "the caller's first line reached the program");
  const output = openOutput();
  const stdout = createStdoutRelay(() => undefined);
  const reading = stdout.attach(output.output);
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

test("a registration refused during reconnect backoff never asks the returning daemon for a turn", async () => {
  await inScene({}, async (scene) => {
    const { daemon, deps, lines } = scene;
    const seat = await program();
    const registration = localRegistration(daemon.root);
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
      const probe = await connected(scene.deps, scene.daemon.root);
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
  await inScene({ pipeInput: [{ ok: true, result: { control: STOP_TASK_COMMAND } }] }, async (scene) => {
    const seat = await program();
    const client = await connected(scene.deps, scene.daemon.root);
    const stop = carryTurns(scene.deps, {
      registration: { ...localRegistration(scene.daemon.root), client },
      relay: seat.relay,
      program: { childId: () => "child-1", cancelScope: () => undefined },
      pipeControl: createPipeControl({ relay: seat.relay, stdout: seat.stdout, uuid: () => "u1" }),
    });
    await until(() => seat.input.some((line) => line.includes("seatd-pipe-stop-task-u1")), "stop_task sent");
    seat.output.say(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          ...Object.fromEntries([["request_id", "seatd-pipe-stop-task-u1"]]),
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
    expect(firstAsk?.args.capabilities).toEqual(["stop-task"]);
    expect(report?.args.controlResult).toMatchObject({ id: "c-1", ok: true, via: "pipe" });
    expect(report?.connection).not.toBe(firstAsk?.connection);
  });
});

test("to a seatd with pipe-control: an outcome the registration connection cannot take goes on the next ask", async () => {
  await inScene(
    {
      pipeInput: [{ ok: true, result: { control: { id: "c-2", kind: "answerQuestion", deny: true } } }],
    },
    async (scene) => {
      const seat = await program();
      const stop = carryTurns(scene.deps, {
        registration: localRegistration(scene.daemon.root),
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
  const script = { pipeSpawn: PLAN, hasChildSeatNews, pipeInput: [] };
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
