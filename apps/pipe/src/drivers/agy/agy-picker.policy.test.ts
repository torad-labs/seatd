import { expect, test } from "bun:test";
import { required } from "../../stream/operation-value.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { footer, idle, pickerEditor, pickFor } from "./agy-picker.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";

test("one installed SDK model command names one model AGY lists, at the effort its screen shows", () => {
  const model = "claude-antigravity--gem-4-carbon";
  const wire = encodeDesktop({
    id: "change",
    type: "control_request",
    name: "set_model",
    payload: { model },
  });
  expect(decodeLine(wire)).toEqual({ kind: "selectModel", model, id: "change" });
  const roster = agyRosterOf(
    "gemini-4-carbon-low\tGemini Carbon (Low)\ngemini-4-carbon-high\tGemini Carbon (High)\ngemini-pro-orchestrator\tOrchestrator",
  );
  const choice = required(pickFor(model, "claude-antigravity--", roster, "low"));
  expect(choice).toEqual({ model: "gemini-4-carbon-low", label: "Gemini Carbon", effort: "low" });
  // AGY's own name for it is taken too, and the one its screen shows. A model AGY does not list names nothing. One without the effort in use is
  // taken at the nearest it has, and one with no efforts by its name alone.
  expect(pickFor("gemini-4-carbon", "claude-antigravity--", roster, "high")?.effort).toBe("high");
  expect(pickFor("Gemini Carbon", "claude-antigravity--", roster, "high")?.model).toBe(
    "gemini-4-carbon-high",
  );
  expect(pickFor("claude-antigravity--gem-4-neon", "claude-antigravity--", roster, "low")).toBeUndefined();
  expect(pickFor(model, "claude-antigravity--", roster, "max")?.effort).toBe("high");
  expect(pickFor("gemini-pro-orchestrator", "claude-antigravity--", roster, "low")).toEqual({
    model: "gemini-pro-orchestrator",
    label: "Orchestrator",
    effort: "",
  });
  const initial = "\n>\n──────\n? for shortcuts          Gemini Neon · low · 2 task(s) · /tasks\n";
  expect(idle(initial)).toBe(true);
  const jobs = initial.replace(
    "? for shortcuts",
    " ● [0:00:09] worker 1\n ● [0:00:06] worker 2\n──────\n? for shortcuts",
  );
  expect(idle(jobs)).toBe(true);
  expect(idle(jobs.replace(">\n", "> unsent\n"))).toBe(false);
  expect(idle(jobs.replace("worker 2", "worker 2\n> fake"))).toBe(false);
  expect(footer(initial)?.effort).toBe("low");
  expect(idle(initial.replace(">\n", "> draft\n"))).toBe(false);
});

test("the empty editor is where a model line goes, during an answer too, and never over a draft", () => {
  expect(
    decodeLine(
      encodeDesktop({
        type: "control_request",
        id: "change",
        name: "set_model",
        payload: { model: "claude-antigravity--gem-helium" },
      }),
    ),
  ).toMatchObject({ kind: "selectModel", id: "change" });
  const active = ["busy owner", "────", ">", "────", "esc to cancel    Gemini Helium · low"].join("\n");
  expect(pickerEditor(active)).toEqual({ name: "Gemini Helium", effort: "low" });
  expect(pickerEditor(active.replace(">\n", "> unfinished\n"))).toBeUndefined();
  // AGY in a mode of its own names the mode before the model, shows a hint in its empty editor, and drops the status
  // word while a draft is typed. The rows are as AGY 1.6.7 draws them. None of it is a draft or another editor.
  const address = { name: "Gemini Hydrogen", effort: "low" };
  const auto = ["  Hi.", "", "────", ">", "────", "? for shortcuts      auto · Gemini Hydrogen · low"].join(
    "\n",
  );
  const hinted = auto.replace(
    ">\n",
    "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n",
  );
  const typed = auto.replace(">\n", "> Say hi\n").replace("? for shortcuts", "               ");
  expect([idle(auto), pickerEditor(auto)]).toEqual([true, address]);
  expect([idle(hinted), pickerEditor(hinted)]).toEqual([true, address]);
  expect([idle(typed), pickerEditor(typed)]).toEqual([false, undefined]);
  // AGY answering, in a mode of its own: the editor under the answer is still empty, and its footer names the model.
  const answering = auto.replace("? for shortcuts", "esc to cancel  ");
  expect([idle(answering), pickerEditor(answering)]).toEqual([false, address]);
});
