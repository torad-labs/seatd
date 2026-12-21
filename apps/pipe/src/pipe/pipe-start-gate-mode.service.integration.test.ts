import { describe, expect, test } from "bun:test";
import { until } from "./_pipe-scene.ts";
import {
  type AskerScene,
  desktopControl,
  inAskerScene,
  SESSION_SERVER,
  startCall,
} from "./_pipe-start-gate-scene.ts";
import { FABLE_LAUNCH, kept, NEON } from "./_pipe-start-scene.ts";
import { callsOn } from "./_pipe-start-seen.ts";

/*
 * A session's `start_session` calls are applied at its word, without asking the user, only while the session is in
 * bypass permissions mode. Desktop asking for bypass is not the program taking it: the mode counts once the program
 * accepts it or says it is in it. A bypass refused, or not answered yet, leaves the starts to be asked about; and a
 * move off bypass counts from the asking, whatever the program answers. A mode asked for in a way no answer can be
 * told to be its own (without an id, or under an id the program still owes another answer for) counts as refused.
 */

type Answer = "success" | "error" | "none";
type Step =
  | { readonly ask: string; readonly answer: Answer; readonly id?: string }
  | { readonly askedWithoutId: string }
  | { readonly owed: string }
  | { readonly said: string };

interface Row {
  readonly name: string;
  readonly launched: string;
  readonly steps: readonly Step[];
  readonly canApply: boolean;
}

const ROWS: readonly Row[] = [
  {
    name: "launched in bypass",
    launched: "bypassPermissions",
    steps: [],
    canApply: true,
  },
  {
    name: "moved into bypass, and the program accepted",
    launched: "acceptEdits",
    steps: [{ ask: "bypassPermissions", answer: "success" }],
    canApply: true,
  },
  {
    name: "asked into bypass, and the program refused",
    launched: "acceptEdits",
    steps: [{ ask: "bypassPermissions", answer: "error" }],
    canApply: false,
  },
  {
    name: "asked into bypass, and the program has not answered",
    launched: "acceptEdits",
    steps: [{ ask: "bypassPermissions", answer: "none" }],
    canApply: false,
  },
  {
    name: "that says it is in bypass",
    launched: "acceptEdits",
    steps: [{ said: "bypassPermissions" }],
    canApply: true,
  },
  {
    name: "asked off bypass, and the program has not answered",
    launched: "bypassPermissions",
    steps: [{ ask: "default", answer: "none" }],
    canApply: false,
  },
  {
    name: "asked off bypass, and the program refused",
    launched: "bypassPermissions",
    steps: [{ ask: "default", answer: "error" }],
    canApply: false,
  },
  {
    name: "in an accepted bypass, asked into plan, and the program refused",
    launched: "acceptEdits",
    steps: [
      { ask: "bypassPermissions", answer: "success" },
      { ask: "plan", answer: "error" },
    ],
    canApply: false,
  },
  {
    name: "refused bypass, that then says it is in bypass",
    launched: "acceptEdits",
    steps: [{ ask: "bypassPermissions", answer: "error" }, { said: "bypassPermissions" }],
    canApply: true,
  },
  {
    name: "launched in bypass, asked off it without an id",
    launched: "bypassPermissions",
    steps: [{ askedWithoutId: "default" }],
    canApply: false,
  },
  {
    name: "asked into bypass without an id",
    launched: "acceptEdits",
    steps: [{ askedWithoutId: "bypassPermissions" }],
    canApply: false,
  },
  {
    name: "asked into bypass under an id the program still owes another answer for, which it then gives",
    launched: "acceptEdits",
    steps: [{ owed: "shared-1" }, { ask: "bypassPermissions", answer: "success", id: "shared-1" }],
    canApply: false,
  },
  {
    name: "launched in bypass, asked off it under an id the program still owes another answer for",
    launched: "bypassPermissions",
    steps: [{ owed: "shared-1" }, { ask: "default", answer: "none", id: "shared-1" }],
    canApply: false,
  },
];

function answerLine(id: string, answer: Answer): string {
  if (answer === "error") {
    return `{"type":"control_response","response":{"subtype":"error","request_id":"${id}","error":"mode refused"}}`;
  }
  return `{"type":"control_response","response":{"subtype":"success","request_id":"${id}","response":{}}}`;
}

function saidLine(mode: string): string {
  return `{"type":"system","subtype":"status","status":null,"permissionMode":"${mode}","session_id":"s-1"}`;
}

/** Desktop's `set_permission_mode` that names no request id. */
function askedWithoutId(mode: string): string {
  return JSON.stringify({ type: "control_request", request: { subtype: "set_permission_mode", mode } });
}

async function play(scene: AskerScene, step: Step, id: string): Promise<void> {
  const { program, host, seen } = scene;
  const hasRead = (text: string) => (): boolean => program.read?.join("").includes(text) === true;
  if ("said" in step) {
    program.say(saidLine(step.said));
    await until(() => seen().includes(saidLine(step.said)), "the program's mode reached Desktop");
    return;
  }
  if ("owed" in step) {
    host.send(`${desktopControl(step.owed, { subtype: "get_context_usage" })}\n`);
    await until(hasRead(step.owed), "the program read what it owes an answer for");
    return;
  }
  if ("askedWithoutId" in step) {
    host.send(`${askedWithoutId(step.askedWithoutId)}\n`);
    await until(hasRead(askedWithoutId(step.askedWithoutId)), "the program read the mode");
    return;
  }
  const asked = step.id ?? id;
  host.send(`${desktopControl(asked, { subtype: "set_permission_mode", mode: step.ask })}\n`);
  await until(hasRead(`"mode":"${step.ask}"`), "the program read the mode");
  if (step.answer !== "none") {
    program.say(answerLine(asked, step.answer));
    await until(() => seen().includes(answerLine(asked, step.answer)), "Desktop read the answer");
  }
}

describe("whether a start is applied at the word of a session", () => {
  test.each(ROWS)("$name", async (row) => {
    await inAskerScene({ model: FABLE_LAUNCH, mode: row.launched }, async (scene) => {
      for (const [at, step] of row.steps.entries()) {
        await play(scene, step, `mode-${at + 1}`);
      }
      scene.program.say(startCall("ask-1", { model: NEON }));
      await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

      expect(kept(scene.store, "n")).toMatchObject([{ canApply: row.canApply }]);
    });
  });
});
