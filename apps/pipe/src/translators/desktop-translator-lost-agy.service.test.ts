import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import { barrier, END_TURN, readStep, say, update } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { compared, linesOf } from "./_desktop-comparison.ts";
import type { DesktopRoute } from "./_desktop-routes.ts";
import { ended, FIRST, message, SECOND, started } from "./_desktop-scenario.ts";

/*
 * What Desktop is shown when `agy` is lost in a turn, by the translator beside the bridge. The bridge gives a message
 * nothing was done with to another `agy`, and Desktop is shown one turn and one answer, including the loss notice.
 */

/** Lost as a process is, whose output ends as its last prompt does; or its prompt alone ends, as the bridge may see it. */
const LOSSES = [
  { how: "its output ends first", isOutputFirst: true },
  { how: "its prompt ends first", isOutputFirst: false },
] as const;

async function lose(route: DesktopRoute, isOutputFirst: boolean): Promise<void> {
  const [agy] = route.scene.agys;
  if (isOutputFirst) {
    agy?.closeIncoming();
    await waitUntil(
      () => route.scene.harness.emitted.some((line) => String(line.content).startsWith("The connection")),
      "the loss was seen",
    );
  }
  route.scene.prompts.at(-1)?.resolve({ kind: "ended" });
}

test("the next agy answers the untouched message once whether or not the first agent read it", async () => {
  for (const { how, isOutputFirst } of LOSSES) {
    for (const isRead of [false, true]) {
      const context = `${how}; read: ${isRead}`;
      const { gaps, fields, told } = await compared(
        async (route) => {
          await started(route, "Go");
          if (isRead) {
            route.scene.wakeup.emit(readStep(route.scene, 1));
            await barrier(route.scene.agys[0]);
          }
          await lose(route, isOutputFirst);
          await waitUntil(() => route.scene.prompts.length === 2, "another agy has it");
          const [, next] = route.scene.agys;
          say(next, "Done after all.");
          await barrier(next);
          route.scene.prompts[1]?.resolve(END_TURN);
          await ended(route);
          expect(
            linesOf(route).filter((line) => line.startsWith("ended")),
            context,
          ).toEqual([`ended ${FIRST} success`]);
        },
        { agyCount: 2 },
      );
      expect(told.translator, context).toEqual(told.bridge);
      expect(gaps, context).toEqual([]);
      expect(fields, context).toEqual([]);
    }
  }
});

test("a turn already producing an answer is cut off regardless of loss order", async () => {
  for (const { how, isOutputFirst } of LOSSES) {
    const { gaps } = await compared(
      async (route) => {
        const [agy] = route.scene.agys;
        await started(route, "Go");
        say(agy, "Working");
        await barrier(agy);
        await lose(route, isOutputFirst);
        await ended(route);
      },
      { agyCount: 2 },
    );
    expect(gaps, how).toEqual([]);
  }
});

test("a second message given in a lost turn ends with that turn in either loss order", async () => {
  for (const { how, isOutputFirst } of LOSSES) {
    const { gaps } = await compared(
      async (route) => {
        await started(route, "Go");
        await route.say(message(SECOND, "And this"));
        await waitUntil(() => route.scene.prompts.length === 2, "agy has the second message");
        await lose(route, isOutputFirst);
        await ended(route);
        expect(linesOf(route), how).toContain(`echo ${SECOND}`);
      },
      { agyCount: 2 },
    );
    expect(gaps, how).toEqual([]);
  }
});

test("the turn Desktop stopped remains stopped regardless of loss order", async () => {
  for (const { how, isOutputFirst } of LOSSES) {
    const { gaps, fields } = await compared(
      async (route) => {
        const [agy] = route.scene.agys;
        await started(route, "Go");
        await route.say(controlLine("stop-1", { subtype: "interrupt" }));
        await waitUntil(() => agy?.calls.some((call) => call.method === "stop") === true, "the stop");
        await lose(route, isOutputFirst);
        await ended(route);
      },
      { agyCount: 2 },
    );
    expect(gaps, how).toEqual([]);
    expect(fields, how).toEqual([]);
  }
});

test("without a replacement the message is answered as not run in either loss order", async () => {
  for (const { how, isOutputFirst } of LOSSES) {
    const { gaps } = await compared(
      async (route) => {
        await started(route, "Go");
        await lose(route, isOutputFirst);
        await ended(route);
        expect(
          linesOf(route).filter((line) => line.startsWith("ended")),
          how,
        ).toHaveLength(1);
      },
      { workingStarts: 1 },
    );
    expect(gaps, how).toEqual([]);
  }
});

test("a new connection's call and its visible row have the same name, without reusing the old target", async () => {
  const { gaps, fields } = await compared(
    async (route) => {
      await started(route, "Go");
      await lose(route, true);
      await waitUntil(() => route.scene.prompts.length === 2, "the new agent has the turn");
      const [, next] = route.scene.agys;
      const toolCallId = "command";
      update(next, {
        sessionUpdate: "tool_call",
        toolCallId,
        kind: "execute",
        name: "run_command",
        title: "Build",
        status: "in_progress",
        rawInput: Object.fromEntries([["CommandLine", "build"]]),
      });
      update(next, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      await barrier(next);
      route.scene.prompts[1]?.resolve(END_TURN);
      await ended(route);
      const row = route.shown.find((line) => line.subtype === "task_started");
      expect(row?.tool_use_id).toBe(toolCallId);
    },
    { agyCount: 2 },
  );
  expect(fields).toEqual([]);
  expect(gaps).toEqual([]);
});

test("a message whose next agy fails as it is opened is answered once, as not run", async () => {
  await compared(
    async (route) => {
      await started(route, "Go");
      await lose(route, true);
      await ended(route);
      expect(linesOf(route).filter((line) => line.startsWith("ended"))).toHaveLength(1);
    },
    { workingStarts: 1, isFailureThrown: true },
  );
});

test("a turn agy answered as it was lost is the answer it gave", async () => {
  const { gaps, fields } = await compared(
    async (route) => {
      const [agy] = route.scene.agys;
      await started(route, "Go");
      say(agy, "Done.");
      await barrier(agy);
      route.scene.prompts[0]?.resolve(END_TURN);
      agy?.closeIncoming();
      await ended(route);
    },
    { agyCount: 2 },
  );
  expect(gaps).toEqual([]);
  expect(fields).toEqual([]);
});
