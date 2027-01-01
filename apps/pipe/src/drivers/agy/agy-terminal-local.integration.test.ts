import { expect, test } from "bun:test";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { bar, type OwnershipScene, panel, paste, scene } from "./_ownership-scene.adapter.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";

/* Protects that what the person types is AGY's to take as it is, its own commands included, and that a chat opens on
 * whatever model AGY shows. The rows are as AGY 1.6.7 draws them. */

const MODE_KEY = "\x1b[9;2u";
const FOOTER = "auto · Claude Sonnet 5.5 · low";
const drawn = (...rows: string[]): string =>
  [...rows, bar, ">", bar, "? for shortcuts   Gemini Helium · low"].join("\n");
const help: string[] = [
  bar,
  ">",
  bar,
  "Antigravity CLI   general",
  "Version 1.6.7",
  "Keyboard: ←/→ switch view  esc close",
  "Gemini Helium · low",
];
const say = (s: OwnershipScene, text: string): unknown =>
  s.bound.read(encodeDesktop(user(crypto.randomUUID(), text)));
const results = (s: OwnershipScene): unknown[] =>
  s.frames.filter((f) => f.type === "result").map((f) => f.result);

test("a chat is open once AGY's editor is free, on any model AGY shows, and asks about all unless told otherwise", async () => {
  const s = scene();
  try {
    const roster = agyRosterOf(
      "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    );
    Object.assign(s.adapter, { opening: "open", roster });
    s.show(["owner", bar, "> half drawn", bar, FOOTER].join("\n"));
    expect(s.adapter.opening).toBe("open");
    s.show(["owner", bar, ">", bar, `? for shortcuts   ${FOOTER}`].join("\n"));
    expect(s.adapter.opening).toBeUndefined();
    // AGY starts in its automatic mode. Two presses of its mode key lead from there to its first one.
    expect(s.writes).toEqual([MODE_KEY.repeat(2)]);
    const payload = { model: "claude-opus-5-5" };
    expect(await s.control({ type: "control_request", name: "set_model", id: "model", payload })).toBe(
      "local",
    );
    expect(s.writes.at(-1)).toBe("/model claude-opus-5-5-low\r");
  } finally {
    await s.close();
  }
});

test("a command AGY answers in a panel is answered with what the panel says, and the panel is closed once", async () => {
  const s = scene();
  try {
    s.show(panel);
    expect(say(s, "/help")).toBe("transferring");
    // The space closes AGY's menu, in which Enter would take whatever command is nearest.
    expect(s.writes).toEqual([`${paste("/help ")}\r`]);
    s.show(help.join("\n"));
    s.show(help.join("\n"));
    expect(s.writes.slice(1)).toEqual(["\x1b"]);
    expect(results(s)).toEqual(["Antigravity CLI   general\nVersion 1.6.7"]);
    s.show(drawn("> /help", "  ⎿  Exited /help command"));
    expect(results(s)).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("a command AGY answers beneath it, and one AGY does not have, end with AGY's own words", async () => {
  const s = scene();
  try {
    s.show(panel);
    say(s, "/effort medium");
    expect(s.writes.at(-1)).toBe(`${paste("/effort medium")}\r`);
    s.show(drawn("> hello", "  Hi.", "> /effort", "  ⎿  Effort set to medium"));
    expect(results(s)).toEqual(["Effort set to medium"]);
    await Bun.sleep(s.adapter.keyboard.ui.submitSpacingMs);
    say(s, "/nosuch");
    await Bun.sleep(s.adapter.keyboard.ui.submitSpacingMs);
    s.show(["owner", bar, "> Unknown command: /nosuch", bar, "Gemini Helium · low"].join("\n"));
    expect(results(s).at(-1)).toBe("Unknown command: /nosuch");
    // AGY keeps the command in its editor behind those words. It is cleared, or the next message would follow it.
    expect(s.writes.at(-1)).toBe("\x15");
  } finally {
    await s.close();
  }
});

test("a message keeps its words: tabs, other line ends and blank lines around it are typed as AGY reads them", async () => {
  const s = scene();
  try {
    s.show(panel);
    expect(say(s, "\n\tif (x)\r\n\t\tgo()\rend\n\n")).toBe("transferring");
    expect(s.writes).toEqual([`${paste("if (x)\n        go()\nend")}\r`]);
  } finally {
    await s.close();
  }
});
