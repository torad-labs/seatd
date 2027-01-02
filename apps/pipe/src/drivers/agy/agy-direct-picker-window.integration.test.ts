import { expect, test } from "bun:test";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { exchangeRecords } from "../../adapters/sqlite/exchange.sqlite.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { session } from "../../translators/_desktop-samples.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { asksCommand } from "./_agy-question-screens.policy.ts";
import { received } from "./_desktop-stdio.adapter.ts";
import { paste } from "./_ownership-scene.adapter.ts";
import { profileText } from "./_terminal-input.adapter.ts";
import { editor } from "./agy-editor.policy.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { questionOf } from "./agy-question.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";
import { loadTerminalProfile } from "./agy-terminal-profile.adapter.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

const TERMINAL_COLUMNS = 112;
const SECOND_TASK = 3;
const { rmSync, temporary, writeFileSync }: typeof fixture = fixture;

const before = "gemini-helium-low";
const after = "gemini-4-neon-low";
const bar = "─".repeat(TERMINAL_COLUMNS);
const input = (model: string, draft = ""): string =>
  [
    "activity",
    bar,
    `>${draft}`,
    bar,
    " ● [0:00:02] one",
    " ● [0:00:02] two",
    bar,
    `? for shortcuts          ${model} · low · 2 task(s) · /tasks`,
  ].join("\n");
const change = encodeDesktop({
  type: "control_request",
  id: "pick",
  name: "set_model",
  payload: { model: "claude-antigravity--gem-4-neon" },
});
const settings = encodeDesktop({ type: "control_request", id: "read", name: "get_settings", payload: {} });
function pickerAdapter(dir: string, ui?: TerminalProfile): InteractiveAgy {
  const standard = { folder: dir, library: "" };
  const adapter = new InteractiveAgy({
    start: (): never => {
      throw new Error("This scene starts no program");
    },
    standard,
    ...(ui && { ui }),
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
    binary: "",
    model: "gemini-helium",
    effort: "low",
    prefix: "claude-antigravity--",
    log: (): void => undefined,
    witness: {
      dir,
      binDir: dir,
      generation: "1",
      origin: { bootId: undefined, pidDomain: undefined },
      close: (): void => undefined,
    },
  });
  return adapter;
}
function windowOf(
  dir: string,
  ui?: TerminalProfile,
): {
  wall: InteractiveAgy;
  show(view: string): void;
  writes: string[];
  output: JsonRecord[];
  bound: ReturnType<typeof bindOperations>;
  current(): string;
} {
  const adapter = pickerAdapter(dir, ui);
  const output: JsonRecord[] = [];
  const writes: string[] = [];
  const translator = desktopOperations({ sessionId: session, uuid: () => crypto.randomUUID() }, (line) =>
    output.push(JSON.parse(line)),
  );
  const bound = bindOperations({ translator, adapter }, dir);
  let frame = input("Gemini Helium", " unsent");
  const wall = adapter;
  Object.assign(adapter, {
    profile: dir,
    roster: agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)"),
    screen: { frame: () => frame, [Symbol.dispose]: (): void => undefined },
    term: { write: (key: string) => writes.push(key), close: (): void => undefined },
  });
  const show = (view: string): void => {
    frame = view;
    wall.redraw();
  };
  return { wall, show, writes, output, bound, current: (): string => frame };
}
/** AGY takes no Enter right after another, a model line's included. A message waits for that, never for a turn's end. */
async function spaced(wall: InteractiveAgy, isTyped: () => boolean): Promise<void> {
  if (!isTyped()) {
    await wall.keyboard.waitForChange();
  }
}
function running(wall: InteractiveAgy): void {
  const { tasks } = wall.routes;
  for (const step of [2, SECOND_TASK]) {
    tasks.launches.set(step, {
      root: "root",
      task: `root/task-${step}`,
      category: "command",
      call: `tool-${step}`,
    });
    tasks.running(step, "root");
  }
}
function journal(path: string, sql: string): unknown[][] {
  const db = exchangeRecords(path);
  try {
    return db.query(sql).values();
  } finally {
    db.close();
  }
}
const attempts = (path: string): unknown[][] =>
  journal(path, "select operation from exchange where phase='attempt'");
const MODELS =
  "select json_extract(data,'$.model') from exchange where operation in ('selectModel','ack') and json_extract(data,'$.model') is not null";
const modelLine: string = `/model ${after}\r`;
// What Desktop is told when the line is typed: that it was typed, and the name on it.
const typed: JsonRecord[] = [
  {
    response: {
      [wireNames.requestId]: "pick",
      subtype: "success",
      response: { [wireNames.requestedModel]: after, source: "native_command" },
    },
  },
];
const unlisted = encodeDesktop({
  type: "control_request",
  id: "unlisted",
  name: "set_model",
  payload: { model: "claude-antigravity--gem-4-carbon" },
});
test("standard binding with two running workers types the parent's model line independently of result or idle", async () => {
  // Keyboard writes are recorded only, and the screens are supplied. No AGY executable is opened.
  const dir = temporary("seatd-picker-");
  const { wall, output, writes, bound, show, current } = windowOf(dir);
  try {
    running(wall);
    const pending = bound.read(change);
    expect(writes).toEqual([]);
    show("Requesting permission for:\ncommand\n> 1. Yes, run command");
    expect(writes).toEqual([]);
    show(input("Gemini Helium"));
    expect(await pending).toBe("local");
    // AGY's own command, whole, on one line. Desktop is told it was typed, and nothing of the request stays here.
    expect(writes).toEqual([modelLine]);
    expect(output.filter((x) => x.type === "control_response")).toMatchObject(typed);
    // A model AGY does not list is refused, and nothing is typed for it.
    expect(await bound.read(unlisted)).toBe("scope_mismatch");
    expect(writes).toEqual([modelLine]);
    expect(output.at(-1)?.response).toMatchObject({ [wireNames.requestId]: "unlisted", subtype: "error" });
    // The model AGY is on is what its screen shows, before it has drawn the change and after.
    expect(await bound.read(settings)).toBe("local");
    expect(output.at(-1)).toMatchObject({ response: { response: { effective: { model: before } } } });
    show(input("Gemini Neon"));
    expect(await bound.read(settings)).toBe("local");
    expect(output.at(-1)).toMatchObject({ response: { response: { effective: { model: after } } } });
    // The same request again is typed again and answered again.
    expect(await bound.read(change)).toBe("local");
    expect(writes).toEqual([modelLine, modelLine]);
    // The journal has them by alias alone: the model asked for, the one refused, and the name typed.
    const rows = journal(bound.path, MODELS);
    const expectedAliases = 3;
    expect(new Set(rows.flat()).size).toBe(expectedAliases);
    expect(JSON.stringify(rows)).not.toContain("neon");
    expect(wall.routes.tasks.shell.size).toBe(2);
    expect(output.some((x) => x.type === "result" || x.subtype === "task_notification")).toBe(false);
    expect(editor(current())).toMatchObject({ model: "Gemini Neon", draft: "" });
    expect(await bound.read(encodeDesktop(user(crypto.randomUUID(), "Confirm")))).toBe("transferring");
    await spaced(wall, () => writes.length > 2);
    expect(writes.at(-1)).toBe(`${paste("Confirm")}\r`);
    expect(received(output)).toEqual(output);
    expect(attempts(bound.path)).toEqual([
      ["selectModel"],
      ["selectModel"],
      ["settings"],
      ["settings"],
      ["selectModel"],
      ["submit"],
    ]);
  } finally {
    wall.finish();
    await bound.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("rapid root input waits for the native keyboard and preserves one command", async () => {
  const dir = temporary("seatd-root-");
  const { wall, show, writes, bound, output } = windowOf(dir);
  try {
    show(input("Gemini Helium"));
    wall.keyboard.lastEnter = wall.keyboard.clock();
    const previous = wall.keyboard.lastEnter;
    const id = crypto.randomUUID();
    const followUp = "Fast follow up";
    const dispatch = bound.read(encodeDesktop(user(id, followUp)));
    expect(writes).toEqual([]);
    expect(await dispatch).toBe("transferring");
    expect(await bound.read(settings)).toBe("local");
    expect(received(output).at(-1)?.type).toBe("control_response");
    await spaced(wall, () => writes.length > 0);
    const minimumGap = 300;
    expect(wall.keyboard.lastEnter - previous).toBeGreaterThanOrEqual(minimumGap);
    expect(writes).toEqual([`\x1b[200~${followUp}\x1b[201~\r`]);
    expect(attempts(bound.path)).toEqual([["submit"], ["settings"]]);
  } finally {
    wall.finish();
    await bound.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("profile controls apply to a new owner, and a model line is never typed over a draft", async () => {
  const dir = temporary("seatd-ui-");
  const path = pathInRoot(dir, ROOT_FILE.harnessProfiles);
  const warnings: string[] = [];
  const log = (message: string): void => {
    warnings.push(message);
  };
  writeFileSync(path, profileText({ picker: "/choose" }));
  const ui = await loadTerminalProfile(log, dir);
  const { wall, writes, show, bound, output } = windowOf(dir, ui);
  try {
    expect(warnings).toEqual([]);
    const configuredSpacing = 64;
    expect(wall.keyboard.ui.submitSpacingMs).toBe(configuredSpacing);
    expect(questionOf(asksCommand("a").replace("> 1. Yes", "> 1. Sure"), ui)?.title).toBe("Command");
    show(input("Gemini Helium"));
    expect(await bound.read(change)).toBe("local");
    expect(writes).toEqual([`/choose ${after}\r`]);
    writeFileSync(path, profileText({ picker: "/bad\r" }));
    const next = await loadTerminalProfile(log, dir);
    expect(next.keys.picker).toBe("/model");
    // The mode key must be a numbered key press, which one write can hold many of. A plain Escape is AGY's cancel key.
    writeFileSync(path, profileText({ mode: "\x1b" }));
    expect((await loadTerminalProfile(log, dir)).keys.mode).toBe("\x1b[9;2u");
    expect(warnings).toHaveLength(2);
    show(input("Gemini Helium", " unsent"));
    const held = bound.read(change);
    await Promise.resolve();
    expect(writes).toHaveLength(1);
    show(input("Gemini Helium"));
    expect(await held).toBe("local");
    expect(writes).toEqual([`/choose ${after}\r`, `/choose ${after}\r`]);
    expect(received(output).some((e) => e.type === "result")).toBe(false);
  } finally {
    wall.finish();
    await bound.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an active root preserves multiline follow-up as one paste and waits for the whole receipt", async () => {
  const dir = temporary("seatd-paragraphs-");
  const { wall, show, writes, bound, output } = windowOf(dir);
  try {
    show(input("Gemini Helium").replace("? for shortcuts", "esc to cancel"));
    const id = crypto.randomUUID();
    const text = "First paragraph\n\n最後";
    expect(await bound.read(encodeDesktop(user(id, text, "next")))).toBe("transferring");
    expect(writes).toEqual([`\x1b[200~${text}\x1b[201~\r`]);
    const entered = wall.keyboard.lastEnter;
    const switching = bound.read(change);
    expect(writes).toHaveLength(1);
    show(input("Gemini Helium"));
    // The editor is free again, and AGY ignores an Enter pressed too soon after the last: the line waits out the gap.
    expect(writes).toHaveLength(1);
    expect(await switching).toBe("local");
    expect(writes.at(-1)).toBe(modelLine);
    expect(wall.keyboard.clock() - entered).toBeGreaterThanOrEqual(wall.keyboard.ui.submitSpacingMs);
    expect(wall.keyboard.pickup("First paragraph", 1)).toEqual([]);
    expect(wall.keyboard.pickup(text, 2)).toEqual([id]);
    expect(wall.keyboard.pickup(text, 2)).toEqual([]);
    const receipts = received(output).filter((v) => v.type === "command_lifecycle" && v.state === "started");
    expect(receipts.map((v) => v.command_uuid)).toEqual([id]);
  } finally {
    wall.finish();
    await bound.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
