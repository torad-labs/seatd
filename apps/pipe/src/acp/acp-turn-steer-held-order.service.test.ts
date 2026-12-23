import { expect, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import type { StartHold } from "./_acp-start-hold.ts";
import {
  END_TURN,
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Where a message `agy` let go of unread waits to be given again: behind a mode change the person made since and behind
 * the message they sent now, even while another message waits behind it. `agy` was stopped holding `u-2` unread, was
 * given it again and exited, and is being opened once more as the person changes the mode and types `u-3` for later.
 */

const ASIDE = "An aside";
const URGENT = "Count hexagons";
const GIVEN_AGAIN = 3;

interface Reopening {
  readonly scene: ReadScene;
  /** The `agy` being opened. */
  readonly next: SeenAgy;
  readonly hold: StartHold;
}

async function reopening(): Promise<Reopening> {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  const [first, next] = scene.agys;
  if (first === undefined || next === undefined) {
    throw new Error("the scene has two agys");
  }
  scene.send("u-2", ASIDE);
  await waitUntil(() => promptsOf(first.agy).length === 2, "u-2 given to agy");
  await scene.control("stop-1", { subtype: "interrupt" });
  await waitUntil(() => promptsOf(first.agy).length === GIVEN_AGAIN, "u-2 given again");
  const hold = scene.holdNextStart();
  first.exit();
  await waitUntil(hold.isBegun, "agy being opened again");
  scene.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  scene.sendLine({ uuid: "u-3", priority: "later", message: { role: "user", content: "Then push" } });
  await scene.quiet();
  return { scene, next, hold };
}

/** `agy` opens and is given its first prompt: the modes it was set to before that, and the prompt. */
async function firstGiven({ scene, next, hold }: Reopening): Promise<readonly [string | undefined, string]> {
  hold.release();
  await waitUntil(() => promptsOf(next.agy).length === 1, "a prompt given to the agy opened again");
  await scene.quiet();
  const { calls } = next.agy;
  const mode = calls
    .slice(
      0,
      calls.findIndex((call) => call.method === "session/prompt"),
    )
    .findLast((call) => call.method === "session/set_mode");
  return [stringField(mode?.params, "modeId"), promptTextOf(next.agy, 1)];
}

/** `agy` finishes its first prompt, then `u-3`'s, which goes last, and Desktop's input closes. */
async function finishBoth({ scene, next }: Reopening): Promise<void> {
  next.finish(1, END_TURN);
  await waitUntil(() => promptsOf(next.agy).length === 2, "u-3 given to agy");
  next.finish(2, END_TURN);
  await scene.end();
}

function outcomeOf(reply: JsonRecord | undefined): string | undefined {
  return stringField(recordField(recordField(reply, "response"), "response"), "outcome");
}

test("Send now goes ahead of a message agy let go of unread, under the mode chosen since, while another waits", async () => {
  const opening = await reopening();
  opening.scene.send("u-4", URGENT);
  const reply = await opening.scene.control(
    "now-1",
    wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", "u-4"],
      ["priority", "now"],
    ]),
  );

  expect(outcomeOf(reply)).toBe("applied");
  expect(await firstGiven(opening)).toEqual(["plan", expect.stringContaining(`${URGENT}\n\n${ASIDE}`)]);
  await finishBoth(opening);
});

test("a message agy let go of unread is given again under the mode chosen since, while another waits", async () => {
  const opening = await reopening();
  await opening.scene.control("stop-2", { subtype: "interrupt" });

  expect(await firstGiven(opening)).toEqual(["plan", expect.stringContaining(ASIDE)]);
  await finishBoth(opening);
});
