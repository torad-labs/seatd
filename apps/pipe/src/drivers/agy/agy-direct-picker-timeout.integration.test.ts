import { expect, jest, test } from "bun:test";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { bar, panel, paste, scene } from "./_ownership-scene.adapter.ts";
import { selection } from "./agy-picker.policy.ts";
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

const select = { kind: "selectModel", id: "first", model: "gemini-helium" } as const;
const send = { kind: "submit", id: "input", parts: ["sample"] } as const;
for (const outcome of ["deny", "disconnect"]) {
  test(`review overlapping an expired picker shares one physical wait, ${outcome}`, async () => {
    const s = scene();
    const { wall, writes } = s;
    try {
      const review = Promise.withResolvers<"approved" | "review_blocked">();
      wall.keyboard.submit(send, review.promise);
      expect(wall.dispatch(select)).toBe("requested");
      const wait = wall.writable(select);
      expect(wait).toBeInstanceOf(Promise);
      expirePicker(wall, select.id);
      expect(wait).toBe(wall.keyboard.waitForChange());
      wall.redraw();
      const held = wall.writable(send);
      expect(held).toBeInstanceOf(Promise);
      if (outcome === "deny") {
        review.resolve("review_blocked");
      } else {
        wall.finish();
        review.resolve("approved");
      }
      await wait;
      await held;
      expect(writes).toEqual(["/model"]);
    } finally {
      await s.close();
    }
  });
}

test("newer selectors cannot bypass a queued picker when its predecessor expires", async () => {
  const s = scene();
  const { wall, writes, bound, show } = s;
  const review = Promise.withResolvers<"review_blocked">();
  try {
    wall.keyboard.submit(send, review.promise);
    expect(await bound.send(select)).toBe("requested");
    const second = bound.send({ ...select, id: "second" });
    expirePicker(wall, select.id);
    const third = bound.send({ ...select, id: "third" });
    expect(writes).toEqual(["/model"]);
    review.resolve("review_blocked");
    expect(await second).toBe("requested");
    expect(wall.address?.id).toBe("second");
    show("Set a model, or run a single prompt on another model\n> /model");
    show("\nSwitch Model\n> Gemini Helium (current)\n  Effort  ◉\n          low\n←/→ effort  enter select");
    show(panel);
    expect(await third).toBe("requested");
    expect(wall.address?.id).toBe("third");
    expect(writes).toEqual(["/model", "/model", "\r", "\r", "/model"]);
  } finally {
    await s.close();
  }
});
test("an existing spacing delay cannot publish on stale picker timeout", async () => {
  const s = scene();
  const { wall, writes } = s;
  const gap = wall.keyboard.ui.submitSpacingMs;
  const clock = { now: gap };
  Object.assign(wall.keyboard, { clock: () => clock.now, lastEnter: gap });
  jest.useFakeTimers();
  try {
    wall.keyboard.submit(send);
    expect(wall.dispatch(select)).toBe("requested");
    expirePicker(wall, select.id);
    clock.now += gap;
    jest.advanceTimersByTime(gap);
    wall.redraw();
    expect(writes).toEqual(["/model"]);
    expect(wall.writable(select)).toBeInstanceOf(Promise);
    wall.finish();
    expect(writes).toEqual(["/model"]);
  } finally {
    jest.useRealTimers();
    await s.close();
  }
});
for (const [next, expected, key] of [
  ["select", "requested", "/model"],
  ["input", "transferring", paste("Next")],
] as const) {
  test(`late footer after timeout cannot confirm the old request or block a fresh ${next}`, async () => {
    const s = scene();
    const { wall, bound, show, writes } = s;
    wall.roster = agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)");
    try {
      show(panel);
      expect(await bound.read(change)).toBe("requested");
      expirePicker(wall, "pick");
      const late = panel.replace("Gemini Helium", "Gemini Neon");
      show(late);
      show(late);
      expect(s.frames.filter((f) => f.type === "control_response")).toMatchObject([
        { response: { subtype: "error", [wireNames.requestId]: "pick" } },
      ]);
      let result: string;
      if (next === "select") {
        result = await bound.send(select);
      } else {
        show(late.replace("? for shortcuts", "esc to cancel"));
        result = await bound.read(encodeDesktop(user(crypto.randomUUID(), "Next", "next")));
      }
      expect(result).toBe(expected);
      expect(writes).toEqual(["/model", key]);
    } finally {
      await s.close();
    }
  });
}

test("the native Helium Low picker accepts both keyboard captions and requires both actions", async () => {
  const target = { model: "gemini-helium", label: "Gemini Helium", effort: "low" };
  for (const hint of [
    "Keyboard: ↑/↓ navigate  ←/→ effort  enter select  esc go back",
    "Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back",
  ]) {
    const menu = [
      "\nSwitch Model",
      "  Gemini Neon",
      "  Gemini Carbon",
      "> Gemini Helium     (current)",
      "  Gemini Hydrogen",
      "  Effort  ◂      ◉──────────○──────────○──────────○      ▸",
      "                low      medium      high       xhigh",
      hint,
    ].join("\n");
    expect(selection(menu.replace("enter ", "space "), target)).toBeUndefined();
    expect(selection(menu.replace("←/→ ", "↑/↓ "), target)).toBeUndefined();
    expect(selection(menu, target)).toBe("\r");
    const s = scene();
    try {
      const request = encodeDesktop({
        type: "control_request",
        name: "set_model",
        id: "choice",
        payload: { model: "claude-antigravity--gem-helium" },
      });
      expect(await s.bound.read(request)).toBe("requested");
      s.show("Set a model, or run a single prompt on another model\n> /model");
      s.show(menu.replace("enter ", "space "));
      s.show(menu.replace("←/→ ", "↑/↓ "));
      expect(s.writes).toEqual(["/model", "\r"]);
      s.show(menu);
      expect(s.writes).toEqual(["/model", "\r", "\r"]);
      s.show(panel);
      expect(s.frames.at(-1)).toMatchObject({
        response: {
          [wireNames.requestId]: "choice",
          subtype: "success",
          response: { [wireNames.selectedModel]: target.model, effort: target.effort },
        },
      });
    } finally {
      await s.close();
    }
  }
});

test("a keyboard observer during submit spacing never becomes a picker hold", async () => {
  const s = scene();
  const { wall, writes } = s;
  const gap = wall.keyboard.ui.submitSpacingMs;
  const clock = { now: gap };
  Object.assign(wall.keyboard, { clock: () => clock.now, lastEnter: gap });
  jest.useFakeTimers();
  try {
    expect(await s.bound.send(send)).toBe("transferring");
    const observed = wall.keyboard.waitForChange();
    expect(writes).toEqual([]);
    clock.now += gap;
    jest.advanceTimersByTime(gap);
    expect(writes).toEqual([`${paste("sample")}\r`]);
    await observed;
    wall.redraw();
    expect(writes).toEqual([`${paste("sample")}\r`]);
  } finally {
    jest.useRealTimers();
    await s.close();
  }
});
