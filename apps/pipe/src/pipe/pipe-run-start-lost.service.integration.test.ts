import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { hostDeps } from "./_pipe-host.ts";
import { argvFor, CALLER_ENV, PLAN, SCOPE, SEAT, until } from "./_pipe-scene.ts";
import { type Answer, type ScriptedDaemon, scriptedDaemon } from "./_pipe-scripted-daemon.ts";
import { UNKNOWN_TOKEN } from "./_pipe-stand-in.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * The launcher's report that its program started, while seatd goes away (32-pipe-seats.md sections 2 and 4): seatd
 * planned the seat, then stopped, restarted or began to shut down before it answered the report. The program runs on
 * in its scope, so the report is lost, not refused: the launcher lets the connection go and registers the program
 * again once a seatd answers, as after any restart, asks for seatd's lines, and reports the program's exit. Only a
 * refusal for good leaves the program without a seat. The daemon answers by the verb it hears
 * (`_pipe-scripted-daemon.ts`); the program is the host's process table (`_pipe-host.ts`).
 */

const REGISTERED_AGAIN = `seatd-pipe: seat ${SEAT} registered again after seatd restarted`;
const TAKEN: JsonValue = { ok: true, result: {} };
const QUIESCED: JsonValue = {
  ok: false,
  error: "BACKEND_DENIED",
  reason: "server is quiesced — not accepting new frames",
};
const NOT_UP: JsonValue = { ok: false, error: "SPAWN_FAILED", reason: `pipe seat ${SEAT} did not come up` };
/** Long enough for several of the launcher's reconnects, which the host fake shortens. */
const SEVERAL_RECONNECTS_MS = 60;

/** A seatd that plans the seat, answers its start report with `atStart`, and then holds it like any restarted seatd. */
function answeringStartWith(atStart: Answer): Promise<ScriptedDaemon> {
  return scriptedDaemon((verb: string): Answer => {
    switch (verb) {
      case "pipeSpawn":
      case "pipeSpawn:adopt":
        return PLAN;
      case "pipeReport:started":
        return atStart;
      case "identify":
        return UNKNOWN_TOKEN;
      case "pipeInput":
        return "hold";
      default:
        return TAKEN;
    }
  });
}

describe("a start report lost as seatd goes away", () => {
  test.each([
    ["the connection closes under it, as at a restart", "close" as const],
    ["seatd answers that it is quiesced, as on its way to a restart", QUIESCED],
  ])(
    "is no refusal when %s: the seat is registered again, seatd's lines asked for, and the exit reported",
    async (_case, atStart) => {
      const daemon = await answeringStartWith(atStart);
      const { host, deps, lines } = hostDeps(CALLER_ENV);
      try {
        host.onStart((process) => {
          process.moveTo(SCOPE);
        });
        const running = runPipe(argvFor(daemon.root), deps);
        await until(() => lines.includes(REGISTERED_AGAIN), "the seat registered again");
        await until(() => daemon.heard.includes("pipeInput"), "seatd's lines asked for");
        expect(daemon.heard.filter((verb) => verb === "pipeSpawn:adopt")).toHaveLength(1);
        const [seated] = host.started;
        seated?.end({ code: 0, signal: undefined });
        expect(await running).toBe(0);
        expect(daemon.heard.at(-1)).toBe("pipeReport:exited");
        expect(host.started).toHaveLength(1);
      } finally {
        daemon.end();
      }
    },
  );
});

describe("a start report seatd refuses for good", () => {
  test("leaves the program running without a seat, and asks seatd nothing more", async () => {
    const daemon = await answeringStartWith(NOT_UP);
    const { host, deps, lines } = hostDeps(CALLER_ENV);
    try {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => lines.some((line) => line.includes("seatd did not take seat")), "the refusal said");
      await Bun.sleep(SEVERAL_RECONNECTS_MS);
      const [seated] = host.started;
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(daemon.heard).toEqual(["pipeSpawn", "pipeReport:started"]);
    } finally {
      daemon.end();
    }
  });
});
