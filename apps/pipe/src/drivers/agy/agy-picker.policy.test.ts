import { expect, test } from "bun:test";
import { required } from "../../stream/operation-value.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { footer, idle, localPickerMenu, pickerEditor, pickFor, selection } from "./agy-picker.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";

test("one installed SDK model command navigates a real selector layout without typing a model prompt", () => {
  const model = "claude-antigravity--gem-4-carbon";
  const wire = encodeDesktop({
    id: "change",
    type: "control_request",
    name: "set_model",
    payload: { model },
  });
  expect(decodeLine(wire)).toEqual({ kind: "selectModel", model, id: "change" });
  const roster = agyRosterOf("gemini-4-carbon-low\tGemini Carbon (Low)");
  const choice = required(pickFor(model, "claude-antigravity--", roster, "low"));
  expect(choice.model).toEqual("gemini-4-carbon");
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
  expect(selection(initial, choice)).toBeUndefined();
  const screen =
    "\nSwitch Model\n> Gemini Neon       (current)\n  Gemini Carbon\n  Gemini Helium\n  Gemini Hydrogen\n\n  Effort  ◂        ●━━━━━━━━━━━━━━◉──────────────○        ▸\n                  low          medium          high\nKeyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back";
  expect(selection(screen, choice)).toBe("\x1b[B");
  const carbon = screen
    .replace("> Gemini Neon", "  Gemini Neon")
    .replace("  Gemini Carbon", "> Gemini Carbon");
  expect(selection(carbon, choice)).toBe("\x1b[D");
  expect(selection(carbon.replace("●━━━━━━━━━━━━━━◉", "◉──────────────○"), choice)).toBe("\r");
});

test("an active command editor and a highlighted command row have separate addresses", () => {
  const help = "Set a model, or run a single prompt on another model";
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
  expect(localPickerMenu(`> /model\n────\n> /model  ${help}`)).toBe(true);
  expect(localPickerMenu(`${help}\n> /model\n────`)).toBe(true);
  expect(localPickerMenu(`> /model\n────\n> /model  ${help}\n> draft`)).toBe(false);
  expect(localPickerMenu("> /model\n────")).toBe(false);
  expect(localPickerMenu(`old log ${help}\n> /model\n────`)).toBe(false);
  expect(localPickerMenu(`${help}\n────\n> /model\n────`)).toBe(false);
  expect(localPickerMenu(`> /model extra\n> /model  ${help}`)).toBe(false);
});
