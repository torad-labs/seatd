import { expect, test } from "bun:test";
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
import { editor } from "./agy-editor.policy.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";
import { correlateHook, plannerEnd } from "./agy-terminal-end.policy.ts";

const TERMINAL_COLUMNS = 112;
const SECOND_TASK = 3;
const { join, rmSync, temporary, writeFileSync }: typeof fixture = fixture;

const low = "gemini-helium-low";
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
const planner: JsonRecord = {
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status: "DONE",
  content: "visible",
  [wireNames.stepIndex]: 4,
  model: low,
};

function pickerAdapter(dir: string): InteractiveAgy {
  const standard = { folder: dir, library: "", namespace: [] };
  const adapter = new InteractiveAgy({
    standard,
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
function windowOf(dir: string): {
  address: { id: string; step: number; invocation: number; fingerprint: string };
  run: NonNullable<ReturnType<typeof hookRunOf>>;
  wall: InteractiveAgy;
  show(view: string): void;
  writes: string[];
  output: JsonRecord[];
  bound: ReturnType<typeof bindOperations>;
  current(): string;
} {
  const adapter = pickerAdapter(dir);
  const output: JsonRecord[] = [];
  const writes: string[] = [];
  const translator = desktopOperations({ sessionId: session, uuid: () => crypto.randomUUID() }, (line) =>
    output.push(JSON.parse(line)),
  );
  const bound = bindOperations({ translator, adapter }, dir);
  let frame = input("Gemini Helium", " unsent");
  const address = { id: "root", step: 0, invocation: 0, fingerprint: "" };
  const run = hookRunOf({
    payload: {
      hookEventName: "Stop",
      conversationId: "root",
      rootConversationId: "root",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: false,
    },
    gone: new Promise<void>(() => undefined),
    answer: () => undefined,
  });
  if (!run) {
    throw new Error("no supplied hook");
  }
  const wall = adapter;
  Object.assign(adapter, {
    turn: address,
    profile: dir,
    roster: agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)"),
    screen: { frame: () => frame, [Symbol.dispose]: (): void => undefined },
    term: { write: (key: string) => writes.push(key), close: (): void => undefined },
  });
  const show = (view: string): void => {
    frame = view;
    wall.redraw();
  };
  return { address, run, wall, show, writes, output, bound, current: (): string => frame };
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
test("standard binding with two running workers routes a parent picker independently of result or idle", async () => {
  // The final keyboard write is recorded only. These are supplied screen
  // fixtures, not model or worker observations. No AGY executable is opened.
  const dir = temporary("seatd-picker-");
  const { wall, address, run, output, writes, bound, show, current } = windowOf(dir);
  try {
    running(wall);
    const { tasks } = wall.routes;
    const pending = bound.read(change);
    expect(writes).toEqual([]);
    show("Requesting permission for:\ncommand\n> 1. Yes, run command");
    expect(writes).toEqual([]);
    correlateHook(address, "root", run);
    expect(plannerEnd([planner], address, true, true)).toBeUndefined();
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
    expect(wall.turn).toBe(address);
    expect(tasks.shell.size).toBe(2);
    expect(output.some((x) => x.type === "result" || x.subtype === "task_notification")).toBe(false);
    expect(await bound.read(settings)).toBe("local");
    expect(output.at(-1)).toMatchObject({ response: { response: { effective: { model: after } } } });
    expect(editor(current())).toMatchObject({ model: "Gemini Neon", draft: "" });
    expect(await bound.read(encodeDesktop(user(crypto.randomUUID(), "Confirm")))).toBe("transferring");
    const confirmation = "Confirm";
    expect(writes.at(-1)).toBe(`\x1b[200~${confirmation}\x1b[201~`);
    show(input("Gemini Neon", " Confirm"));
    expect(writes.at(-1)).toBe("\r");

    expect(received(output)).toEqual(output);
    expect(attempts(bound.path)).toEqual([["selectModel"], ["settings"], ["submit"]]);
  } finally {
    wall.finish();
    await bound.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("assistant metadata reports the planner of that reply, falling back to the launch value only when absent", () => {
  const out: JsonRecord[] = [];
  const projection = desktopOperations({ sessionId: session, uuid: () => crypto.randomUUID() }, (line) =>
    out.push(JSON.parse(line)),
  );
  projection.tell({ kind: "ready", id: "open", model: low });
  projection.tell({
    kind: "terminal",
    id: "later",
    status: "success",
    result: { response: "one", model: after },
  });
  projection.tell({ kind: "terminal", id: "without", status: "success", result: { response: "two" } });
  expect(received(out).filter((v) => v.type === "assistant")).toMatchObject([
    { message: { model: after } },
    { message: { model: low } },
  ]);
});
