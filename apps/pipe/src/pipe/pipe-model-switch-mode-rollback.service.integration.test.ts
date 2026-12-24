import { expect, test } from "bun:test";
import {
  answerLine,
  askLine,
  inModeScene,
  modesOn,
  saidLine,
  toldOf,
  untilRead,
} from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";
import { SET_TRANSLATOR } from "./_pipe-turn-scene.ts";

/*
 * A replacement that does not take the switch is stopped and the program it replaced is started again. What the
 * replacement accepted, said or was asked while it ran counts for that program: it is started in the mode the
 * session moved to meanwhile, not in the mode it had before the switch. Each case reads the argv of the program
 * started again.
 */

const REPLACEMENT_LAUNCH = 2;
const ROLLBACK_LAUNCH = 3;

const CASES = [
  { name: "accepted a move to plan and then refused the switch", plan: "accepted", ending: "refused" },
  { name: "said it moved to plan and then refused the switch", plan: "said", ending: "refused" },
  { name: "was asked for plan, never answered, and refused the switch", plan: "asked", ending: "refused" },
  {
    name: "accepted a move to plan and then ended without answering the switch",
    plan: "accepted",
    ending: "ended",
  },
] as const;

test("rollback carries restrictions learned by a replacement even when the switch itself fails", async () => {
  for (const { name, plan, ending } of CASES) {
    const started = await inModeScene("bypassPermissions", async ({ host, seen }) => {
      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === REPLACEMENT_LAUNCH, "the replacement started");
      const [, replacement] = host.started;
      await untilRead(replacement, '"r1"');
      if (plan === "said") {
        replacement?.say(saidLine("plan"));
        await until(() => seen().includes(saidLine("plan")), "the replacement's mode reached Desktop");
      } else {
        host.send(`${askLine("p1", "plan")}\n`);
        await untilRead(replacement, '"p1"');
      }
      if (plan === "accepted") {
        replacement?.say(answerLine("p1", "success"));
        await until(() => toldOf(seen(), "p1").length === 1, "Desktop was told plan was taken");
      }
      if (ending === "refused") {
        replacement?.say(answerLine("r1", "error"));
      } else {
        replacement?.end({ code: 1, signal: undefined });
      }
      await until(() => host.started.length === ROLLBACK_LAUNCH, "the program before it started again");
      return { before: modesOn(replacement?.argv ?? []), after: modesOn(host.started.at(-1)?.argv ?? []) };
    });
    expect(started, name).toEqual({ before: ["bypassPermissions"], after: ["plan"] });
  }
});
