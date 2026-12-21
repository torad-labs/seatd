import { describe, expect, test } from "bun:test";
import { until } from "./_pipe-scene.ts";
import { desktopControl, inAskerScene, SESSION_SERVER, startCall } from "./_pipe-start-gate-scene.ts";
import { FABLE_LAUNCH, kept, NEON } from "./_pipe-start-scene.ts";
import { callsOn } from "./_pipe-start-seen.ts";

/*
 * A session's `start_session` calls are applied at its word, without asking the user, only while the session is in
 * bypass permissions mode. Desktop asking for bypass is not the program taking it: the mode counts once the program
 * accepts it or says it is in it. A bypass refused, or not answered yet, leaves the starts to be asked about; and a
 * move off bypass counts from the asking, whatever the program answers.
 */

type Answer = "success" | "error" | "none";
type Step = { readonly ask: string; readonly answer: Answer } | { readonly said: string };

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

describe("whether a start is applied at the word of a session", () => {
  test.each(ROWS)("$name", async (row) => {
    await inAskerScene(
      { model: FABLE_LAUNCH, mode: row.launched },
      async ({ program, host, store, seen }) => {
        let asked = 0;
        for (const step of row.steps) {
          if ("said" in step) {
            program.say(saidLine(step.said));
            await until(() => seen().includes(saidLine(step.said)), "the program's mode reached Desktop");
          } else {
            asked += 1;
            const id = `mode-${asked}`;
            host.send(`${desktopControl(id, { subtype: "set_permission_mode", mode: step.ask })}\n`);
            await until(() => program.read?.join("").includes(id) === true, "the program read the mode");
            if (step.answer !== "none") {
              program.say(answerLine(id, step.answer));
              await until(() => seen().includes(answerLine(id, step.answer)), "Desktop read the answer");
            }
          }
        }
        program.say(startCall("ask-1", { model: NEON }));
        await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

        expect(kept(store, "n")).toMatchObject([{ canApply: row.canApply }]);
      },
    );
  });
});
