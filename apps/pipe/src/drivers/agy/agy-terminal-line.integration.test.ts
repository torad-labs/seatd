import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import {
  bar,
  liveEditor,
  type OwnershipScene,
  panel,
  paste,
  queue,
  row,
  scene,
} from "./_ownership-scene.adapter.ts";

const MODE_KEY = "\x1b[9;2u";
const PICTURE = /@(?<path>\S+\.png)/u;
const shownIn = (mode: string): string => panel.replace("Gemini Helium", `${mode} · Gemini Helium`);
const choose = (s: OwnershipScene, mode: string): unknown =>
  s.control({ type: "control_request", name: "set_permission_mode", id: mode, payload: { mode } });
const answers = (s: OwnershipScene): JsonRecord[] => s.frames.filter((f) => f.type === "control_response");

const modes = (s: OwnershipScene): unknown[] =>
  s.frames.filter((f) => f.type === "system" && f.subtype === "status").map((f) => f.permissionMode);

test("a mode is reached by AGY's key, pressed once at a time, and what is typed next waits for the last press", async () => {
  const s = scene();
  try {
    Object.assign(s.adapter.keyboard, { ui: { ...s.adapter.keyboard.ui, keySpacingMs: 1 } });
    s.show(panel);
    expect(await choose(s, "plan")).toBe("local");
    expect(s.writes).toEqual([MODE_KEY]);
    expect(answers(s)).toMatchObject([{ response: { response: { mode: "plan" } } }]);
    const late = s.bound.read(encodeDesktop(user(crypto.randomUUID(), "hello")));
    s.show(shownIn("accept-edits"));
    expect(s.writes).toEqual([MODE_KEY]);
    const presses = [MODE_KEY, MODE_KEY, MODE_KEY];
    while (s.writes.length < presses.length) {
      await Bun.sleep(1);
    }
    expect(s.writes).toEqual(presses);
    s.show(shownIn("plan"));
    expect(await late).toBe("transferring");
    expect(s.writes).toEqual([...presses, `${paste("hello")}\r`]);
    s.show(shownIn("plan"));
    // Desktop asked for it, so there is nothing to tell.
    expect(modes(s)).toEqual([]);
  } finally {
    await s.close();
  }
});

test("an AGY that ends between two presses of its mode key gets no more of them", async () => {
  const s = scene();
  Object.assign(s.adapter.keyboard, { ui: { ...s.adapter.keyboard.ui, keySpacingMs: 1 } });
  s.show(panel);
  await choose(s, "plan");
  s.adapter.keyboard.fail();
  await s.close();
  await Bun.sleep(2 + 2);
  expect(s.writes).toEqual([MODE_KEY]);
});

test("a mode AGY is in already takes no key, one it does not have is refused, and the mode it shows is told once", async () => {
  const s = scene();
  try {
    s.show(shownIn("accept-edits"));
    s.show(shownIn("accept-edits"));
    expect(modes(s)).toEqual(["acceptEdits"]);
    expect(await choose(s, "acceptEdits")).toBe("local");
    expect(await choose(s, "dontAsk")).toBe("launch_only");
    expect(s.writes).toEqual([]);
    // This AGY has no automatic mode: its key goes past it, and AGY shows where it is.
    expect(await choose(s, "auto")).toBe("local");
    expect(s.writes).toEqual([MODE_KEY]);
    s.show(shownIn("plan"));
    s.show(shownIn("plan"));
    s.show(shownIn("plan"));
    expect(modes(s)).toEqual(["acceptEdits", "plan"]);
    // From the last of its modes AGY goes on to the first.
    expect(await choose(s, "default")).toBe("local");
    expect(s.writes.at(-1)).toBe(MODE_KEY);
  } finally {
    await s.close();
  }
});

test("the screen AGY closes on, which shows no mode, is not told as a change of mode", async () => {
  const s = scene();
  try {
    s.show(shownIn("plan"));
    await s.control({ type: "control_request", name: "end_session", id: "end", payload: {} });
    s.show(panel);
    expect(modes(s)).toEqual(["plan"]);
  } finally {
    await s.close();
  }
});

/** AGY was asked to open, and its terminal is not there yet: the scene's own, to be given back. */
function opening(s: OwnershipScene): unknown {
  const { term } = s.adapter;
  Object.assign(s.adapter, { opening: "opening", term: undefined });
  return term;
}

test("messages sent while AGY opens wait for its editor, and are typed in their order after the chat is open", async () => {
  const s = scene();
  try {
    Object.assign(s.adapter.keyboard, { ui: { ...s.adapter.keyboard.ui, submitSpacingMs: 0 } });
    const term = opening(s);
    const sent = ["one", "two"].map((text) => s.bound.read(encodeDesktop(user(crypto.randomUUID(), text))));
    // What is drawn before AGY has an editor frees nothing.
    Object.assign(s.adapter, { term });
    s.show("starting");
    await Bun.sleep(0);
    expect([s.frames, s.writes]).toEqual([[], []]);
    s.show(panel);
    expect(await sent[0]).toBe("transferring");
    expect(answers(s)).toMatchObject([
      { response: { subtype: "success", ...Object.fromEntries([["request_id", "opening"]]) } },
    ]);
    s.show(panel);
    expect(await sent[1]).toBe("transferring");
    expect(s.writes).toEqual([`${paste("one")}\r`, `${paste("two")}\r`]);
  } finally {
    await s.close();
  }
});

test("a Stop pressed as a message is typed follows once AGY has taken the message", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    queue(s, live, [user(crypto.randomUUID(), "first")]);
    fixture.writeFileSync(file, row("first", 0));
    live([]);
    expect(await s.bound.read(encodeDesktop(user(crypto.randomUUID(), "D", "next")))).toBe("transferring");
    // AGY shows what was typed and has not taken it yet: its cancel key would only clear that.
    live([], "D");
    const stop = s.control({ type: "control_request", name: "interrupt", id: "stop", payload: {} });
    expect([s.writes.at(-1), answers(s)]).toEqual([`${paste("D")}\r`, []]);
    live(["D"]);
    expect(await stop).toBe("transferring");
    expect(s.writes.at(-1)).toBe("\x1b");
  } finally {
    await s.close();
  }
});

test("a message that waited for an AGY that never opened is told to have failed, once", async () => {
  const s = scene();
  try {
    // It waits for the terminal alone, whether or not anyone has asked AGY to open.
    Object.assign(s.adapter, { term: undefined });
    const uuid = crypto.randomUUID();
    const sent = s.bound.read(encodeDesktop(user(uuid, "hello")));
    s.wall.finish();
    expect(await sent).toBe("unavailable");
    const ends = s.frames.filter((frame) => frame.type === "result");
    expect(ends).toMatchObject([{ [wireNames.userMessageUuid]: uuid, [wireNames.isError]: true }]);
    expect(s.writes).toEqual([]);
  } finally {
    await s.close();
  }
});

test("a folder added to the chat is one line typed at AGY, and a path that is no one line is never typed", async () => {
  const s = scene();
  const add = (path: string): unknown => {
    const payload = Object.fromEntries([["mount_path", path]]);
    return s.control({ type: "control_request", name: "add_directory", id: path, payload });
  };
  try {
    s.show(panel);
    expect(await add("/work/other")).toBe("local");
    expect(s.writes).toEqual(["/add-dir /work/other\r"]);
    expect(await add("/work/a\n/model b")).toBe("scope_mismatch");
    expect(await add("relative")).toBe("scope_mismatch");
    expect(s.writes).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("a picture is kept in the chat's private folder, and AGY is given its name after the text", async () => {
  const s = scene();
  try {
    s.show(panel);
    const sent = user(crypto.randomUUID(), "what is this");
    const source = {
      type: "base64",
      data: btoa("png"),
      ...Object.fromEntries([["media_type", "image/png"]]),
    };
    const frame = JSON.parse(encodeDesktop(sent));
    frame.message.content = [
      { type: "text", text: "what is this" },
      { type: "image", source },
    ];
    expect(s.bound.read(JSON.stringify(frame))).toBe("transferring");
    const path = PICTURE.exec(s.writes.at(-1) ?? "")?.groups?.path ?? "";
    expect(s.writes.at(-1)).toBe(`${paste(`what is this @${path}`)}\r`);
    expect(path.startsWith(s.dir)).toBe(true);
    expect(await Bun.file(path).text()).toBe("png");
  } finally {
    await s.close();
  }
});

test("AGY's screen with an overlay over its editor takes no mode key", async () => {
  const s = scene();
  try {
    s.show(["owner", bar, "> half a draft", bar, "Gemini Helium · low"].join("\n"));
    const asked = choose(s, "plan");
    expect(s.writes).toEqual([]);
    s.show(panel);
    expect(await asked).toBe("local");
    expect(s.writes).toEqual([MODE_KEY]);
  } finally {
    await s.close();
  }
});
