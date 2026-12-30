import { expect, test } from "bun:test";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { bar, panel, paste, scene } from "./_ownership-scene.adapter.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";
import { expirePicker } from "./agy-terminal-controls.adapter.ts";

const change = encodeDesktop({
  type: "control_request",
  id: "pick",
  name: "set_model",
  payload: { model: "claude-antigravity--gem-4-neon" },
});
for (const mode of ["draft", "menu", "foreign"] as const) {
  test(`picker timeout releases only its own UI and reports uncertainty, ${mode}`, async () => {
    const s = scene();
    const { wall, show, bound, writes, frames: output } = s;
    wall.roster = agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)");
    try {
      show(panel);
      expect(await bound.read(change)).toBe("requested");
      if (mode === "menu") {
        show(`Set a model, or run a single prompt on another model\n> /model\n${bar}`);
        show(
          "\nSwitch Model\n  Gemini Neon\n> Gemini Helium (current)\n\n  Effort  ◂        ◉──────────────○\n                  low          medium\nKeyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back",
        );
      } else if (mode === "draft") {
        show(panel.replace(">\n", "> /model\n"));
      } else {
        show(panel.replace(">\n", "> user draft\n"));
      }
      const count = writes.length;
      expirePicker(wall, "pick");
      const expected = {
        foreign: [],
        menu: [wall.keyboard.ui.keys.cancel],
        draft: [wall.keyboard.ui.keys.clear],
      };
      expect(writes.slice(count)).toEqual(expected[mode]);
      expect(output.at(-1)).toMatchObject({ response: { subtype: "error", [wireNames.requestId]: "pick" } });
      const send = bound.read(encodeDesktop(user(crypto.randomUUID(), "Next")));
      show(panel);
      expect(await send).toBe("transferring");
      expect(writes.at(-1)).toBe(`${paste("Next")}\r`);
    } finally {
      await s.close();
    }
  });
}
