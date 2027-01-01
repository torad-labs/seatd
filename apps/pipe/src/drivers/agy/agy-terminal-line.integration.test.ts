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
const PRESS_WAIT_MS = 30;
const choose = (s: OwnershipScene, mode: string): unknown =>
  s.control({ type: "control_request", name: "set_permission_mode", id: mode, payload: { mode } });
const answers = (s: OwnershipScene): JsonRecord[] => s.frames.filter((f) => f.type === "control_response");

test("AGY's mode key is pressed until AGY shows the mode asked for, whatever modes AGY has, and a message waits", async () => {
  const s = scene();
  try {
    s.show(panel);
    expect(await choose(s, "plan")).toBe("transferring");
    const late = s.bound.read(encodeDesktop(user(crypto.randomUUID(), "hello")));
    // Drawn again as it was, AGY has not taken the press yet.
    s.show(panel);
    expect(s.writes).toEqual([MODE_KEY]);
    s.show(shownIn("accept-edits"));
    expect(s.writes).toEqual([MODE_KEY, MODE_KEY]);
    expect(answers(s)).toEqual([]);
    // This AGY goes from there straight to its plan mode: it has no automatic one.
    s.show(shownIn("plan"));
    s.show(shownIn("plan"));
    expect(answers(s)).toMatchObject([{ response: { response: { mode: "plan" } } }]);
    expect(await late).toBe("transferring");
    expect(s.writes).toEqual([MODE_KEY, MODE_KEY, `${paste("hello")}\r`]);
  } finally {
    await s.close();
  }
});

test("a mode AGY is in already takes no key, and one it does not have is refused after one round or at once", async () => {
  const s = scene();
  const failed = (): boolean[] => answers(s).map((f) => JSON.stringify(f).includes('"subtype":"error"'));
  try {
    Object.assign(s.adapter.keyboard, {
      ui: { ...s.adapter.keyboard.ui, pressWaitMs: PRESS_WAIT_MS },
    });
    s.show(shownIn("accept-edits"));
    expect(await choose(s, "acceptEdits")).toBe("local");
    expect(await choose(s, "dontAsk")).toBe("launch_only");
    expect(s.writes).toEqual([]);
    expect(await choose(s, "auto")).toBe("transferring");
    for (const shown of [shownIn("plan"), panel, shownIn("accept-edits"), shownIn("accept-edits")]) {
      s.show(shown);
    }
    expect(s.writes).toEqual([MODE_KEY, MODE_KEY, MODE_KEY]);
    expect(failed()).toEqual([false, true, true]);
    // A press AGY shows nothing of is answered, and the keyboard is free again.
    expect(await choose(s, "plan")).toBe("transferring");
    await Bun.sleep(PRESS_WAIT_MS * 2);
    expect(failed()).toEqual([false, true, true, true]);
    expect(s.adapter.keyboard.busy()).toBe(false);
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

test("nobody is asked about a read in the chat's folders; another place and a command are the person's to allow", async () => {
  const s = scene();
  try {
    s.show(panel);
    // What the person attached is theirs to have read, wherever it is kept.
    const attached = Object.fromEntries([["AbsolutePath", `${s.dir}/attached.png`]]);
    expect(s.ask("view_file", "zero", attached).answers).toEqual([{ decision: "auto_approve" }]);
    s.adapter.folders.push(s.dir);
    const inside = s.ask("view_file", "one", Object.fromEntries([["AbsolutePath", `${s.dir}/a.txt`]]));
    expect(inside.answers).toEqual([{ decision: "auto_approve" }]);
    expect(s.frames).toEqual([]);
    const outside = s.ask("view_file", "two", Object.fromEntries([["AbsolutePath", "/etc/hosts"]]));
    const command = s.ask("run_command", "three", { [wireNames.commandLine]: "ls" });
    expect([outside.answers, command.answers]).toEqual([[], []]);
    expect(s.frames).toHaveLength(2);
    // An edit there is asked about until AGY shows that it takes edits.
    const edit = Object.fromEntries([["TargetFile", `${s.dir}/b.txt`]]);
    expect(s.ask("write_to_file", "four", edit).answers).toEqual([]);
    s.show(shownIn("accept-edits"));
    expect(s.ask("write_to_file", "five", edit).answers).toEqual([{ decision: "auto_approve" }]);
    // In its automatic mode AGY judges a command itself.
    s.show(shownIn("auto"));
    const judged = s.ask("run_command", "six", { [wireNames.commandLine]: "ls" });
    expect(judged.answers).toEqual([{ decision: "allow" }]);
    // What else it would ask about on its own screen, where nobody is, the person is asked.
    const before = s.frames.length;
    expect(s.ask("mcp_parcels_lookup", "seven", { parcel: "A1" }).answers).toEqual([]);
    expect(s.frames).toHaveLength(before + 1);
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
    expect(await asked).toBe("transferring");
    expect(s.writes).toEqual([MODE_KEY]);
  } finally {
    await s.close();
  }
});
