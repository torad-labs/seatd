import { expect, test } from "bun:test";
import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { argvFor, inScene, PROGRAM, SCOPE, SEAT, until } from "./_pipe-scene.ts";
import { UNKNOWN_TOKEN } from "./_pipe-stand-in.ts";
import { cliArgv, switchPlan } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { createPipeControl } from "./pipe-control.service.ts";
import { createRelay } from "./pipe-relay.service.ts";
import { runPipe } from "./pipe-run.service.ts";
import type { Registration } from "./pipe-run.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";
import { carryTurns } from "./pipe-turns.service.ts";

/*
 * A pipe seat registering its running program again with a restarted seatd whose fleet is full (32-pipe-seats.md
 * section 4): a full fleet stays full, so the launcher takes the refusal as final, says so once, and leaves seatd
 * alone, instead of asking again each second and having seatd scan its scopes each time. The refusal that does clear,
 * a survivor scan that has not answered yet, is retried in pipe-run.service.integration.test.ts. A refusal since the
 * seat was killed ends the launcher and what it runs, as the kill of a program does.
 */

/** Long enough for several of the launcher's reconnects, which the host fake shortens. */
const SEVERAL_RECONNECTS_MS = 60;
const FULL_FLEET_REASON = "SEAT_CAPACITY_EXHAUSTED: 4/4 seats occupied (4 live, 0 exited-with-pending-scope)";
const FULL_FLEET: JsonValue = { ok: false, error: "BACKEND_DENIED", reason: FULL_FLEET_REASON };
const STOPPING: JsonValue = {
  ok: false,
  error: "BACKEND_DENIED",
  reason: REFUSAL_REASON.spawnAdmissionClosed,
};
const KILLED: JsonValue = {
  ok: false,
  error: "BACKEND_DENIED",
  reason: `pipeSpawn adopt refused: ${REFUSAL_REASON.seatKilled}, so a program started for it since is ended`,
};
const SIGTERM_EXIT = 143;
/** The poll that took a control command, the one after, and one more once seatd answers that. */
const POLLS_PAST_THE_CONTROL = 3;

function localRegistration(root: string): Registration {
  return {
    plan: { seat: SEAT, token: "tok", argv: [], env: {}, scope: undefined },
    executable: "/opt/claude",
    args: [],
    group: undefined,
    root,
    hostSession: undefined,
    client: undefined,
    pid: 1,
    isDone: false,
    isOutageSaid: false,
    hasReplaced: false,
  };
}

test("takes a full fleet's capacity refusal as final, and asks seatd no more", async () => {
  await inScene({}, async ({ daemon, host, deps, lines }) => {
    host.onStart((process) => {
      process.moveTo(SCOPE);
    });
    const running = runPipe(argvFor(daemon.root), deps);
    await until(() => daemon.reports().length === 1, "the start report");

    daemon.restart({ pipeSpawn: FULL_FLEET, identify: UNKNOWN_TOKEN });
    const refused = `seatd-pipe: seatd would not register seat ${SEAT} again: ${FULL_FLEET_REASON}`;
    await until(() => lines.includes(refused), "the refusal said");
    await Bun.sleep(SEVERAL_RECONNECTS_MS);
    expect(daemon.sent("pipeSpawn")).toHaveLength(2);
    expect(lines.some((line) => line.includes("retrying"))).toBe(false);
    expect(host.started[0]?.signals).toEqual([]);

    host.started[0]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("ends, with whatever it runs, once seatd says the seat was killed while it switched with no connection", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    const running = new Set<number>();
    host.onStart((process) => {
      process.moveTo(SCOPE);
      running.add(process.pid);
    });
    host.onSignal((process, signal) => {
      running.delete(process.pid);
      process.end({ code: undefined, signal });
    });
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const launcher = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => daemon.reports().length === 1, "the start report");

    daemon.restart({
      identify: UNKNOWN_TOKEN,
      pipeSpawn: () => {
        const [, next] = host.started;
        if (next === undefined) {
          return STOPPING;
        }
        // seatd ends the program it is asked to register, so the launcher would start the one before again.
        running.delete(next.pid);
        next.end({ code: undefined, signal: "SIGKILL" });
        return KILLED;
      },
    });
    host.send(`${SET_TRANSLATOR}\n`);
    expect(await launcher).toBe(SIGTERM_EXIT);
    expect([...running]).toEqual([]);
  });
});

test("stops polling pipeInput on a permanent refusal instead of spinning", async () => {
  const permanentRefusal: JsonValue = {
    ok: false,
    error: "INVALID_ARGUMENTS",
    reason: "seat name rejected permanently",
  };
  await inScene({ pipeInput: [permanentRefusal] }, async ({ daemon, host, deps, lines }) => {
    host.onStart((process) => {
      process.moveTo(SCOPE);
    });
    const running = runPipe(argvFor(daemon.root), deps);
    await until(
      () => lines.some((line) => line.includes("stopped asking for lines")),
      "permanent refusal logged",
    );
    await Bun.sleep(SEVERAL_RECONNECTS_MS);
    expect(daemon.sent("pipeInput")).toHaveLength(1);

    host.started[0]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("goes on asking for lines after an ask that seatd closed the connection on as idle", async () => {
  // seatd says so in place of an answer when an ask, as after the machine slept, reaches a connection it is closing.
  const idleTimeout: JsonValue = { ok: false, error: "BACKEND_DENIED", reason: REFUSAL_REASON.idleTimeout };
  const line = '{"type":"user","message":{"role":"user","content":"after the idle close"}}';
  await inScene(
    { pipeInput: [idleTimeout, { ok: true, result: { id: "a-1", line } }] },
    async ({ daemon, host, deps, lines }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => host.started[0]?.read?.join("") === `${INITIALIZE}\n${line}\n`, "the line put in");
      expect(lines.some((said) => said.includes("stopped asking for lines"))).toBe(false);

      host.started[0]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
  );
});

test("tells a seatd without pipe-control nothing of control: no capabilities, results or reports", async () => {
  await inScene(
    { pipeInput: [{ ok: true, result: { control: { id: "c-1", kind: "answerQuestion", deny: true } } }] },
    async ({ daemon, deps }) => {
      const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
      const caller = Promise.withResolvers<void>();
      const pumping = relay.pump(
        (async function* callerInput(): AsyncGenerator<Uint8Array> {
          yield new TextEncoder().encode("first\n");
          await caller.promise;
        })(),
      );
      await until(() => relay.hasFirstLine(), "first line written");
      const registration = localRegistration(daemon.root);
      const connected = await deps.connect(daemon.root);
      if (!connected.ok) {
        throw new Error("the stand-in daemon refused a connection");
      }
      registration.client = connected.value;
      const stop = carryTurns(deps, {
        registration,
        relay,
        program: { childId: () => "child-1", cancelScope: () => undefined },
        pipeControl: createPipeControl({ relay, stdout: createStdoutRelay(() => undefined) }),
      });
      await until(() => daemon.sent("pipeInput").length >= 2, "the poll after the control command");
      daemon.offer({ ok: true, result: {} });
      await until(() => daemon.sent("pipeInput").length >= POLLS_PAST_THE_CONTROL, "a third poll");
      stop();
      connected.value.close();
      caller.resolve();
      await pumping;

      for (const asked of daemon.sent("pipeInput")) {
        expect(asked).not.toHaveProperty("capabilities");
        expect(asked).not.toHaveProperty("controlResult");
        expect(asked).not.toHaveProperty("isControlReport");
      }
    },
  );
});
