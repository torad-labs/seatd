import { controlLine } from "./_acp-fake.ts";
import type { StartHold } from "./_acp-start-hold.ts";
import { type ReadScene, type SeenAgy, startReadScene } from "./_acp-steer-read-scene.ts";
import { promptCalls, promptTextOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Scenes of `u-2`, which `agy` let go of unread, waiting to be given again, and what the person does meanwhile.
 */

const ASIDE = "An aside";
const URGENT = "Count hexagons";
const THIRD_PROMPT = 3;

interface Reopening {
  readonly scene: ReadScene;
  /** The `agy` being opened. */
  readonly next: SeenAgy;
  readonly hold: StartHold;
}

/** The first of `count` `agy`s runs `u-1` and holds `u-2`, a message of this `origin`, unread. */
async function holdingUnread(
  count: number,
  origin: "human" | "task-notification" = "human",
): Promise<{ readonly scene: ReadScene; readonly first: SeenAgy }> {
  const scene = await startReadScene(count, { uuid: "u-1", text: "Count tilings" });
  const [first] = scene.agys;
  if (first === undefined) {
    throw new Error("the scene has no agy");
  }
  scene.sendLine({ uuid: "u-2", origin: { kind: origin }, message: { role: "user", content: ASIDE } });
  await waitUntil(() => promptCalls(first.agy).length === 2, "u-2 given to agy");
  return { scene, first };
}

/** `agy` exits, and the next one is being opened until the hold is released. */
async function exited(scene: ReadScene, first: SeenAgy): Promise<Reopening> {
  const [, next] = scene.agys;
  if (next === undefined) {
    throw new Error("the scene has no second agy");
  }
  const hold = scene.holdNextStart();
  first.exit();
  await waitUntil(hold.isBegun, "agy being opened again");
  return { scene, next, hold };
}

async function choosePlan(scene: ReadScene): Promise<void> {
  scene.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await scene.quiet();
}

type Mode = "default" | "plan";

/** The mode `agy` was given its `nth` prompt in, and that prompt. */
async function given(scene: ReadScene, { agy }: SeenAgy, nth: number): Promise<readonly [Mode, string]> {
  await waitUntil(() => promptCalls(agy).length === nth, `prompt ${nth} given to agy`);
  await scene.quiet();
  let mode: Mode = "default";
  if (promptCalls(agy)[nth - 1]?.isPlan === true) {
    mode = "plan";
  }
  return [mode, promptTextOf(agy, nth)];
}

/** The person sends `u-4` and presses Send now on it: what Desktop is answered. */
async function sendNow(scene: ReadScene): Promise<string | undefined> {
  scene.send("u-4", URGENT);
  const reply = await scene.control(
    "now-1",
    wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", "u-4"],
      ["priority", "now"],
    ]),
  );
  return stringField(recordField(recordField(reply, "response"), "response"), "outcome");
}

export { ASIDE, choosePlan, exited, given, holdingUnread, type Reopening, sendNow, THIRD_PROMPT, URGENT };
