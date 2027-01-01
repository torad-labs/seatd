import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { bar, type OwnershipScene, panel, paste, scene } from "./_ownership-scene.adapter.ts";

const MODE_KEY = "\x1b[9;2u";
/** From AGY's first mode, past accept-edits and auto. */
const TO_PLAN = 3;
const PICTURE = /@(?<path>\S+\.png)/u;
const shownIn = (mode: string): string => panel.replace("Gemini Helium", `${mode} · Gemini Helium`);
const choose = (s: OwnershipScene, mode: string): unknown =>
  s.control({ type: "control_request", name: "set_permission_mode", id: mode, payload: { mode } });
const answers = (s: OwnershipScene): JsonRecord[] => s.frames.filter((f) => f.type === "control_response");

test("a mode is reached with AGY's own mode key, from the mode its screen shows, and one it has not is refused", async () => {
  const s = scene();
  try {
    s.show(panel);
    expect(await choose(s, "plan")).toBe("local");
    expect(s.writes).toEqual([MODE_KEY.repeat(TO_PLAN)]);
    s.show(shownIn("plan"));
    expect(await choose(s, "acceptEdits")).toBe("local");
    expect(s.writes.at(-1)).toBe(MODE_KEY.repeat(2));
    // Asked for the mode AGY is in already, nothing is typed.
    s.show(shownIn("accept-edits"));
    expect(await choose(s, "acceptEdits")).toBe("local");
    expect(s.writes).toHaveLength(2);
    expect(await choose(s, "dontAsk")).toBe("launch_only");
    expect(s.writes).toHaveLength(2);
    expect(answers(s).map((f) => JSON.stringify(f).includes('"subtype":"error"'))).toEqual([
      false,
      false,
      false,
      true,
    ]);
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
    expect(s.writes).toEqual([MODE_KEY.repeat(TO_PLAN)]);
  } finally {
    await s.close();
  }
});
