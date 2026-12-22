import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import { barrier, END_TURN, readStep, say } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { compared, linesOf } from "./_desktop-comparison.ts";
import type { DesktopRoute } from "./_desktop-routes.ts";
import { ended, FIRST, message, NO_WINDOW, SAYS_REPLY, SECOND, started } from "./_desktop-scenario.ts";

/*
 * What Desktop is shown when `agy` is lost in a turn, by the translator beside the bridge. The bridge gives a message
 * nothing was done with to another `agy`, and Desktop is shown one turn and one answer. `-` is what only the bridge
 * shows: no fact says that a connection was lost.
 */

const NOTICE = "- notice The connection to the agent closed unexpectedly.";
/** The bridge ends every turn that went wrong as a `success` that is an error; the translator one that was cut off as such. */
const CUT_OFF = [`- ended ${FIRST} success`, `+ ended ${FIRST} error_during_execution`];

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

for (const { how, isOutputFirst } of LOSSES) {
  for (const isRead of [false, true]) {
    test(`a message agy did nothing with (read: ${isRead}) is answered once, by the next agy, when ${how}`, async () => {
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
          expect(linesOf(route).filter((line) => line.startsWith("ended"))).toEqual([
            `ended ${FIRST} success`,
          ]);
        },
        { agyCount: 2 },
      );
      expect(told.translator).toEqual(told.bridge);
      expect(gaps).toEqual([NOTICE]);
      expect(fields).toEqual([`ended ${FIRST} success: ${SAYS_REPLY} ${NO_WINDOW}`]);
    });
  }

  test(`a turn agy had begun to answer ends as it is when ${how}`, async () => {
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
    // The bridge says the connection was lost when it sees that, which may be before or after the turn's result.
    expect(gaps.toSorted()).toEqual([NOTICE, ...CUT_OFF].toSorted());
  });

  test(`a second message given in the turn ends with it when ${how}`, async () => {
    const { gaps } = await compared(
      async (route) => {
        await started(route, "Go");
        await route.say(message(SECOND, "And this"));
        await waitUntil(() => route.scene.prompts.length === 2, "agy has the second message");
        await lose(route, isOutputFirst);
        await ended(route);
        expect(linesOf(route)).toContain(`echo ${SECOND}`);
      },
      { agyCount: 2 },
    );
    expect(gaps.toSorted()).toEqual([NOTICE, ...CUT_OFF].toSorted());
  });

  test(`a turn Desktop stopped ends as stopped when ${how}`, async () => {
    const { gaps, fields } = await compared(
      async (route) => {
        const [agy] = route.scene.agys;
        await started(route, "Go");
        await route.say(controlLine("stop-1", { subtype: "interrupt" }));
        await waitUntil(
          () => agy?.calls.some((call) => call.method === "session/cancel") === true,
          "the stop",
        );
        await lose(route, isOutputFirst);
        await ended(route);
      },
      { agyCount: 2 },
    );
    expect(gaps).toEqual([NOTICE]);
    expect(fields).toEqual([`ended ${FIRST} error_during_execution: ${NO_WINDOW}`]);
  });

  test(`a message no other agy can be opened for is answered as not run when ${how}`, async () => {
    const { gaps } = await compared(
      async (route) => {
        await started(route, "Go");
        await lose(route, isOutputFirst);
        await ended(route);
        expect(linesOf(route).filter((line) => line.startsWith("ended"))).toHaveLength(1);
      },
      { workingStarts: 1 },
    );
    expect(gaps.toSorted()).toEqual([NOTICE, ...CUT_OFF].toSorted());
  });
}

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
  expect(gaps).toEqual([NOTICE]);
  expect(fields).toEqual([`ended ${FIRST} success: ${SAYS_REPLY} ${NO_WINDOW}`]);
});
