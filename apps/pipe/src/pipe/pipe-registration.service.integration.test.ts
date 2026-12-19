import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { argvFor, inScene, SCOPE, SEAT, until } from "./_pipe-scene.ts";
import { type Answer, scriptedDaemon } from "./_pipe-scripted-daemon.ts";
import { UNKNOWN_TOKEN } from "./_pipe-stand-in.ts";
import { createPipeControl } from "./pipe-control.service.ts";
import { reportExit } from "./pipe-exit-report.service.ts";
import { createRelay } from "./pipe-relay.service.ts";
import { runPipe } from "./pipe-run.service.ts";
import type { Registration } from "./pipe-run.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";
import { carryTurns } from "./pipe-turns.service.ts";

/*
 * A pipe seat registering its running program again with a restarted seatd whose fleet is full (32-pipe-seats.md
 * section 4): a full fleet stays full, so the launcher takes the refusal as final, says so once, and leaves seatd
 * alone, instead of asking again each second and having seatd scan its scopes each time. The refusal that does clear,
 * a survivor scan that has not answered yet, is retried in pipe-run.service.integration.test.ts.
 */

/** Long enough for several of the launcher's reconnects, which the host fake shortens. */
const SEVERAL_RECONNECTS_MS = 60;
const FULL_FLEET_REASON = "SEAT_CAPACITY_EXHAUSTED: 4/4 seats occupied (4 live, 0 exited-with-pending-scope)";
const FULL_FLEET: JsonValue = { ok: false, error: "BACKEND_DENIED", reason: FULL_FLEET_REASON };
const PINNED_LINE = '{"type":"user","message":{"role":"user","content":"stale pinned"}}';
const FOLLOW_LINE = '{"type":"user","message":{"role":"user","content":"follow-up"}}';
const EXPECTED_REPLACED_POLLS = 3;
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

    host.started[0]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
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

test("preserves unwritten acks across replaced insertions without dropping the next line returned by seatd", async () => {
  await inScene(
    {
      pipeInput: [
        { ok: true, result: { id: "p-1", line: PINNED_LINE, isPinned: true } },
        { ok: true, result: { id: "p-2", line: FOLLOW_LINE } },
      ],
    },
    async ({ daemon, deps }) => {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const received: string[] = [];
      let currentChildId = "child-1";
      const relay = createRelay({
        write: (bytes: Uint8Array): void => {
          received.push(decoder.decode(bytes));
        },
        end: (): void => undefined,
      });
      const gate = Promise.withResolvers<void>();
      const pumping = relay.pump(
        (async function* input(): AsyncGenerator<Uint8Array> {
          yield encoder.encode("first\n");
          await gate.promise;
        })(),
      );
      await until(() => received.join("") === "first\n", "first line written");

      const stop = carryTurns(deps, {
        registration: localRegistration(daemon.root),
        relay,
        program: {
          childId: () => {
            const id = currentChildId;
            currentChildId = "child-2";
            return id;
          },
          cancelScope: () => undefined,
        },
      });
      await until(() => daemon.sent("pipeInput").length >= EXPECTED_REPLACED_POLLS, "all three polls heard");
      stop();
      gate.resolve();
      await pumping;

      const [, secondAsk, thirdAsk] = daemon.sent("pipeInput");
      expect(secondAsk).toMatchObject({ unwritten: "p-1" });
      expect(thirdAsk).toMatchObject({ written: "p-2" });
      expect(received.join("")).toBe(`first\n${FOLLOW_LINE}\n`);
    },
  );
});

describe("reportExit retries transient failures within its deadline", () => {
  test("reconnects immediately and reports exit when the held socket closes mid-report", async () => {
    let attempts = 0;
    const daemon = await scriptedDaemon((verb: string): Answer => {
      if (verb === "pipeReport:exited") {
        attempts += 1;
        if (attempts === 1) {
          return "close";
        }
        return { ok: true, result: {} };
      }
      return { ok: true, result: {} };
    });
    const lines: string[] = [];
    await inScene({}, async ({ deps }) => {
      try {
        const connected = await deps.connect(daemon.root);
        if (!connected.ok) {
          throw new Error(connected.error);
        }
        const registration: Registration = { ...localRegistration(daemon.root), client: connected.value };
        await reportExit(
          {
            ...deps,
            err: (line: string): void => {
              lines.push(line);
            },
          },
          registration,
          { code: 2, signal: undefined },
        );
        expect(attempts).toBe(2);
        expect(lines).toEqual([]);
      } finally {
        daemon.end();
      }
    });
  });
});

describe("reportExit retries connect when daemon is unreachable", () => {
  test("retries connect when the daemon is briefly unreachable during exit reporting", async () => {
    const daemon = await scriptedDaemon((): Answer => ({ ok: true, result: {} }));
    const lines: string[] = [];
    await inScene({}, async ({ deps }) => {
      try {
        let connects = 0;
        await reportExit(
          {
            ...deps,
            err: (line: string): void => {
              lines.push(line);
            },
            connect: async (root: string | undefined) => {
              connects += 1;
              if (connects === 1) {
                return { ok: false as const, error: "connect ECONNREFUSED" };
              }
              return await deps.connect(root);
            },
          },
          localRegistration(daemon.root),
          { code: undefined, signal: "SIGTERM" },
        );
        expect(connects).toBe(2);
        expect(daemon.heard).toEqual(["pipeReport:exited"]);
        expect(lines).toEqual([]);
      } finally {
        daemon.end();
      }
    });
  });
});

describe("reportExit stops on permanent refusal", () => {
  test("logs a permanent refusal once without retrying", async () => {
    const reason = `no process of pipe seat ${SEAT} runs under that token`;
    const daemon = await scriptedDaemon((): Answer => ({ ok: false, error: "UNKNOWN_SEAT", reason }));
    const lines: string[] = [];
    await inScene({}, async ({ deps }) => {
      try {
        await reportExit(
          {
            ...deps,
            err: (line: string): void => {
              lines.push(line);
            },
          },
          localRegistration(daemon.root),
          { code: 2, signal: undefined },
        );
        expect(daemon.heard).toEqual(["pipeReport:exited"]);
        expect(lines).toEqual([`seatd-pipe: seatd did not take the exit of seat ${SEAT}: ${reason}`]);
      } finally {
        daemon.end();
      }
    });
  });

  test("skips connecting when re-registration was permanently refused and no socket is held", async () => {
    let connects = 0;
    await inScene({}, async ({ daemon, deps }) => {
      const registration: Registration = { ...localRegistration(daemon.root), isRefused: true };
      await reportExit(
        {
          ...deps,
          connect: (root: string | undefined) => {
            connects += 1;
            return deps.connect(root);
          },
        },
        registration,
        { code: 0, signal: undefined },
      );
      expect(connects).toBe(0);
    });
  });
});
