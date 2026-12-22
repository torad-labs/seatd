import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { launchRefusalOf } from "@seatd/protocol/wire-refusals";
import {
  argvFor,
  inScene,
  PLAN,
  PROGRAM,
  PROGRAM_ARGS,
  PROGRAM_EXIT,
  SCOPE,
  SEAT,
  until,
} from "./_pipe-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import { freeSeatNameIn, type UnnamedSeat } from "./pipe-seat-name.service.ts";

/*
 * Launchers started in the same moment pick the same name for their seats, since none is listed yet. seatd gives it
 * to one of them; the others take the next name, so each program still runs in a seat, within its caps. A name the
 * caller gave is the caller's to change.
 */

const FIRST = "project-claude";
const PICKED: readonly string[] = [FIRST, "project-claude-2", "project-claude-3"];
/** How long the test gives a launcher to ask for a seat it should not, after it has the name to ask for. */
const LATE_SETTLE_MS = 100;
const WITHOUT_SEAT = "the program runs without a seat";

/** A seatd whose other seats hold `names`, though its list does not show them yet. */
function withTaken(names: readonly string[]): (asked: JsonObject) => JsonValue {
  return ({ seat }: JsonObject): JsonValue => {
    if (typeof seat !== "string" || !names.includes(seat)) {
      return PLAN;
    }
    const { code, reason } = launchRefusalOf({ kind: "alreadyLive", seat });
    return { ok: false, error: code, reason };
  };
}

describe("a seat's name that another launcher took in the same moment", () => {
  test("is passed over for the next free one, and the program runs in its seat", async () => {
    await inScene({ pipeSpawn: withTaken(PICKED.slice(0, 2)) }, async ({ daemon, host, deps, lines }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const nameFor = (input: UnnamedSeat): Promise<string> => freeSeatNameIn(deps.cwd, input);
      const argv = ["--root", daemon.root, "--", PROGRAM, ...PROGRAM_ARGS];
      const running = runPipe(argv, { ...deps, nameFor });
      await until(() => daemon.reports().length === 1, "the start report");
      host.started[0]?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(daemon.sent("pipeSpawn").map((args) => args.seat)).toEqual(PICKED);
      expect(daemon.reports().map((report) => report.kind)).toEqual(["started", "exited"]);
      expect(lines.filter((line) => line.includes(WITHOUT_SEAT))).toEqual([]);
    });
  });

  test("is not changed when the caller gave it: the launcher says so once, and the program runs", async () => {
    await inScene({ pipeSpawn: withTaken([SEAT]) }, async ({ daemon, host, deps, lines }) => {
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => host.started.length === 1, "the program started without a seat");
      host.started[0]?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines).toEqual([
        `seatd-pipe: seatd refused the seat ${SEAT}: seat already spawned: ${SEAT}; ${WITHOUT_SEAT}`,
      ]);
      expect(daemon.sent("pipeSpawn")).toHaveLength(1);
    });
  });
});

describe("a seat's name still sought when the admission deadline passes", () => {
  test("asks for no seat: the program runs already", async () => {
    await inScene({ pipeSpawn: withTaken(PICKED.slice(0, 1)) }, async ({ daemon, host, deps, lines }) => {
      const nameFor = async (input: UnnamedSeat): Promise<string> => {
        if (input.refused.size > 0) {
          host.passDeadline();
          await until(() => host.started.length === 1, "the program started without a seat");
        }
        return await freeSeatNameIn(deps.cwd, input);
      };
      const argv = ["--root", daemon.root, "--", PROGRAM, ...PROGRAM_ARGS];
      const running = runPipe(argv, { ...deps, nameFor });
      await until(() => daemon.sent("list").length === 2, "the second name looked for");
      await Bun.sleep(LATE_SETTLE_MS);
      host.started[0]?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(daemon.sent("pipeSpawn").map((args) => args.seat)).toEqual(PICKED.slice(0, 1));
      expect(lines).toHaveLength(1);
    });
  });

  test("is not looked for again when seatd says after the deadline that it is taken", async () => {
    await inScene({ pipeSpawn: "never" }, async ({ daemon, host, deps, lines }) => {
      const nameFor = (input: UnnamedSeat): Promise<string> => freeSeatNameIn(deps.cwd, input);
      const argv = ["--root", daemon.root, "--", PROGRAM, ...PROGRAM_ARGS];
      const running = runPipe(argv, { ...deps, nameFor });
      await until(() => daemon.sent("pipeSpawn").length === 1, "the admission asked for");
      host.passDeadline();
      await until(() => host.started.length === 1, "the program started without a seat");
      daemon.offer(withTaken(PICKED)({ seat: FIRST }));
      await Bun.sleep(LATE_SETTLE_MS);
      host.started[0]?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(daemon.sent("list")).toHaveLength(1);
      expect(lines).toHaveLength(1);
    });
  });
});
