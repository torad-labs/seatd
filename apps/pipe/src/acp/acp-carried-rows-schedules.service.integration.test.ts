import { afterAll, expect, test } from "bun:test";
import { CARRIED_TEST_MS, listedNow, lose, lostWithCommand } from "./_acp-carried-rows-scene.ts";
import { intentLeftIn } from "./_acp-launch-stops-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { sceneSchedules } from "./_acp-reconnect-schedules.ts";
import { cameTo } from "./_acp-stop-outcome.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The list of running rows written while no `agy` is open is the whole of what runs: the commands that outlived
 * their connection, and the schedules the session runs itself, which no connection's loss ends. Desktop replaces its
 * list with each one it is given, so a list short of a schedule would tell it the schedule had ended. Through the
 * real session, its own scheduler over its real bridge, the real witnesses and folders and a real shell.
 */

afterAll(endOwned);

/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;

test(
  "a Stop refused with no agy open lists the session's own schedule beside the still-running carried row",
  async () => {
    const schedules = sceneSchedules();
    await inReconnectScene(
      async (scene) => {
        const started: End[] = [];
        try {
          await scene.control("init", { subtype: "initialize" });
          const { old, shell, row } = await lostWithCommand(scene, started);
          await schedules.arm("Check the build");
          const ownedRow = (): string | undefined =>
            scene.emitted
              .filter((line) => line.subtype === "task_started")
              .flatMap((line) => stringField(line, "task_id") ?? [])
              .find((id) => id.startsWith("seatd-schedule-"));
          await waitUntil(() => ownedRow() !== undefined, "the schedule's row");
          await lose(scene, old);
          // An earlier stop of the command's launch left its intent, and no word that the signal was sent.
          await intentLeftIn(old.dir);

          const reply = await scene.stop(row, "stop-uncertain");
          expect(reply).toMatchObject(cameTo("uncertain"));
          const listed = listedNow(scene);
          expect(listed).toContain(row);
          expect(listed).toContain(ownedRow() ?? "no schedule");
          await Bun.sleep(SETTLE_MS);
          expect(isProcessRunning(shell.pid)).toBe(true);
        } finally {
          endEach(started);
        }
      },
      { deps: schedules.deps },
    );
  },
  CARRIED_TEST_MS,
);

test(
  "a schedule stopped while no agy is open has ended in the session's record too",
  async () => {
    const schedules = sceneSchedules();
    const facts: SessionFact[] = [];
    const observeInteraction = (fact: SessionFact): void => {
      facts.push(fact);
    };
    await inReconnectScene(
      async (scene) => {
        const started: End[] = [];
        try {
          await scene.control("init", { subtype: "initialize" });
          const { old } = await lostWithCommand(scene, started);
          await schedules.arm("Check the build");
          const tasks = (status: string): readonly string[] =>
            facts.flatMap((fact) => {
              if (
                fact.kind !== "task" ||
                fact.status !== status ||
                !fact.task.startsWith("seatd-schedule-")
              ) {
                return [];
              }
              return [fact.task];
            });
          await waitUntil(() => tasks("started").length === 1, "the schedule in the record");
          await lose(scene, old);
          const [schedule = ""] = tasks("started");
          expect(tasks("ended")).toEqual([]);
          const reply = await scene.stop(schedule, "stop-schedule");
          expect(recordField(reply, "response")).toMatchObject({ subtype: "success" });
          expect(tasks("ended")).toEqual([schedule]);
        } finally {
          endEach(started);
        }
      },
      { deps: { ...schedules.deps, observeInteraction } },
    );
  },
  CARRIED_TEST_MS,
);
