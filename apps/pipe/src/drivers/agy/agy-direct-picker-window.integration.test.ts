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
import { received } from "./_desktop-stdio.adapter.ts";
import { paste } from "./_ownership-scene.adapter.ts";
import { profileText } from "./_terminal-input.adapter.ts";
import { editor } from "./agy-editor.policy.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { activePermission } from "./agy-prompt.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";
import { loadTerminalProfile } from "./agy-terminal-profile.adapter.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

const TERMINAL_COLUMNS = 112;
const SECOND_TASK = 3;
const { join, rmSync, temporary, writeFileSync }: typeof fixture = fixture;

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
  const standard = { folder: dir, library: "", namespace: [] };
  const adapter = new InteractiveAgy({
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
function attempts(path: string): unknown[] {
  const db = exchangeRecords(path);
  try {
    return db.query("select operation from exchange where phase='attempt'").values();
  } finally {
    db.close();
  }
}
const confirmed = [
  {
    response: {
      [wireNames.requestId]: "pick",
      subtype: "success",
      response: { [wireNames.selectedModel]: "gemini-4-neon", source: "native_picker", effort: "low" },
    },
  },
];
function selections(path: string): unknown[][] {
  const audit = exchangeRecords(path);
  try {
    const rows = audit
      .query(
        "select json_extract(data,'$.model') from exchange where operation in ('selectModel','ack') and json_extract(data,'$.model') is not null",
      )
      .values();
    return rows;
  } finally {
    audit.close();
  }
}
test("standard binding with two running workers routes a parent picker independently of result or idle", async () => {
  // The final keyboard write is recorded only. These are supplied screen
  // fixtures, not model or worker observations. No AGY executable is opened.
  const dir = temporary("seatd-picker-");
  const { wall, output, writes, bound, show, current } = windowOf(dir);
  try {
    running(wall);
    const { tasks } = wall.routes;
    const pending = bound.read(change);
    expect(writes).toEqual([]);
    show("Requesting permission for:\ncommand\n> 1. Yes, run command");
    expect(writes).toEqual([]);
    show(input("Gemini Helium"));
    expect(await pending).toBe("requested");
    expect(writes).toEqual(["/model"]);
    show(input("Gemini Helium", " /model"));
    expect(writes).toEqual(["/model"]);
    show(`Set a model, or run a single prompt on another model\n> /model x\n${bar}`);
    expect(writes).toEqual(["/model"]);
    show(`Set a model, or run a single prompt on another model\n> /model\n${bar}`);
    const menu =
      "\nSwitch Model\n> Gemini Neon\n  Gemini Helium (current)\n\n  Effort  ◂        ◉──────────────○\n                  low          medium\nKeyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back";
    show(menu);
    show(menu);
    expect(writes).toEqual(["/model", "\r", "\r"]);
    expect(output.some((x) => x.type === "control_response")).toBe(false);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "Gemini Neon (Low)" }));
    show(input("Gemini Neon"));
    show(current());
    expect(output.filter((x) => x.type === "control_response")).toMatchObject(confirmed);
    const rows = selections(bound.path);
    const expectedAliases = 3;
    expect(rows).toHaveLength(expectedAliases);
    expect(new Set(rows.flat()).size).toBe(2);
    expect(JSON.stringify(rows)).not.toContain("neon");
    expect(tasks.shell.size).toBe(2);
    expect(output.some((x) => x.type === "result" || x.subtype === "task_notification")).toBe(false);
    expect(await bound.read(settings)).toBe("local");
    expect(output.at(-1)).toMatchObject({ response: { response: { effective: { model: after } } } });
    expect(editor(current())).toMatchObject({ model: "Gemini Neon", draft: "" });
    expect(await bound.read(encodeDesktop(user(crypto.randomUUID(), "Confirm")))).toBe("transferring");
    expect(writes.at(-1)).toBe(`${paste("Confirm")}\r`);
    expect(received(output)).toEqual(output);
    expect(attempts(bound.path)).toEqual([["selectModel"], ["settings"], ["submit"]]);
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
    // Wait for the transport notification, never the end of the turn.
    if (writes.length === 0) {
      await wall.keyboard.waitForChange();
    }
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
test("profile controls apply to a new owner and never enter unrecognized picker text", async () => {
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
    expect(activePermission("Review:\nsynthetic\n> Confirm", ui)).toBe("synthetic");
    show(input("Gemini Helium"));
    expect(await bound.read(change)).toBe("requested");
    expect(writes).toEqual(["/choose"]);
    writeFileSync(path, profileText({ picker: "/bad\r" }));
    const next = await loadTerminalProfile(log, dir);
    expect(next.keys.picker).toBe("/model");
    expect(warnings).toHaveLength(1);
    show("> /choose\n────");
    expect(writes).toEqual(["/choose"]);
    show("Pick one\n> /choose\n────");
    expect(writes).toEqual(["/choose", "\r"]);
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
    const switching = bound.read(change);
    expect(writes).toHaveLength(1);
    show(input("Gemini Helium"));
    expect(await switching).toBe("requested");
    expect(writes.at(-1)).toBe("/model");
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
