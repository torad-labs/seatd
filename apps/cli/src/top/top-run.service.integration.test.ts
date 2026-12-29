import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { DEFAULT_LEVELS } from "../roster/roster-groups.policy.ts";
import { createFakeTerminal, type FakeTerminal, until } from "../session/_fake-terminal.ts";
import { fieldsOf } from "../session/_stand-in-wire.ts";
import { PLAIN_LOOK } from "../style/_plain-look.ts";
import { statusReply } from "../workspace/_workspace-status-reply.ts";
import { startTopDaemon, type TopDaemon } from "./_top-daemon.ts";
import { runTopView } from "./top-run.service.ts";
import { createTopScreen } from "./top-screen.service.ts";

const SEAT = "api";
const LISTED: JsonValue = { ok: true, result: { seats: [{ seat: SEAT, pid: 1 }] } };
const CSI = "\u001b[";
const OPENED = `${CSI}?1049h${CSI}?25l`;
const ERASE_LINE_END = `${CSI}K`;
/** An interval no test reaches the end of. */
const NEVER_MS = 60_000;
const NARROW = { cols: 80, rows: 24 };

function environmentOf(home: string): CliEnvironment {
  return {
    env: Object.fromEntries([["HOME", home]]),
    cwd: "/",
    isStdinTty: true,
    output: { out: (): void => undefined, err: (): void => undefined },
    readStdin: (): Promise<string> => Promise.resolve(""),
  };
}

/** Runs the view on the daemon until `use` is done with it, and then quits it with `q`. */
async function withTop(
  daemon: TopDaemon,
  options: { readonly intervalMs: number; readonly cols?: number },
  use: (tty: FakeTerminal) => Promise<void>,
): Promise<void> {
  const tty = createFakeTerminal({ size: { cols: options.cols ?? NARROW.cols, rows: NARROW.rows } });
  const environment = environmentOf(daemon.root);
  const screen = createTopScreen(tty, environment.output);
  const ended = runTopView({
    command: { name: "top", levels: DEFAULT_LEVELS, intervalMs: options.intervalMs },
    environment,
    rootFlag: daemon.root,
    look: PLAIN_LOOK,
    tty,
    screen,
  });
  try {
    await until(() => tty.written.at(-1)?.includes(SEAT) === true, "the seats");
    await use(tty);
  } finally {
    tty.type("q");
    await ended;
    screen.release();
    daemon.end();
  }
}

/** The view over a terminal that refuses every write, as a closed pipe does, with no daemon to read. */
async function exitOverRefusingTerminal(): Promise<number> {
  const tty = createFakeTerminal({ writeError: new Error("EPIPE: the terminal went away") });
  const environment = environmentOf("/nonexistent-home");
  const screen = createTopScreen(tty, environment.output);
  try {
    return await runTopView({
      command: { name: "top", levels: DEFAULT_LEVELS, intervalMs: NEVER_MS },
      environment,
      rootFlag: "/nonexistent-seatd-root",
      look: PLAIN_LOOK,
      tty,
      screen,
    });
  } finally {
    screen.release();
  }
}

test("a terminal that refuses the drawing ends the view with a failure, not as a quit", async () => {
  expect(await exitOverRefusingTerminal()).toBe(1);
});

test("an open status panel says the seat is gone once the daemon no longer knows it", async () => {
  const replies = [statusReply(SEAT, "idle")];
  const gone: JsonValue = { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat: api" };
  const daemon = await startTopDaemon(
    new Map([
      ["list", (): JsonValue => LISTED],
      ["status", (): JsonValue => replies.shift() ?? gone],
    ]),
  );
  await withTop(daemon, { intervalMs: 20 }, async (tty) => {
    tty.type("s");
    await until(() => tty.written.some((drawing) => drawing.includes("declaration")), "the status");
    await until(() => tty.written.at(-1)?.includes("unknown seat: api") === true, "the refusal");
    expect(tty.written.at(-1)).not.toContain("declaration");
  });
});

test("a panel is drawn as wide as the terminal is after a resize", async () => {
  const reply = fieldsOf(statusReply(SEAT, "idle"));
  const lastAssistant = { text: "word ".repeat(NARROW.cols), source: "none" };
  const status: JsonValue = { ...reply, result: { ...fieldsOf(reply.result), lastAssistant } };
  const daemon = await startTopDaemon(
    new Map([
      ["list", (): JsonValue => LISTED],
      ["status", (): JsonValue => status],
    ]),
  );
  await withTop(daemon, { intervalMs: NEVER_MS, cols: 120 }, async (tty) => {
    tty.type("s");
    await until(() => tty.written.at(-1)?.includes("declaration") === true, "the status");
    const before = tty.written.length;
    tty.resize(NARROW);
    await until(() => tty.written.length > before, "the drawing after the resize");
    const lines = (tty.written.at(-1) ?? "").replaceAll(ERASE_LINE_END, "").split("\r\n");
    const edge = lines.find((line) => line.includes("╭")) ?? "";
    expect(edge).toEndWith("╮");
    expect(Bun.stringWidth(edge)).toBe(NARROW.cols);
  });
});

test("an attach that ends while a reading is under way starts no second one beside it", async () => {
  const held = Promise.withResolvers<JsonValue>();
  const lists: (JsonValue | Promise<JsonValue>)[] = [LISTED, held.promise];
  const daemon = await startTopDaemon(
    new Map<string, () => JsonValue | Promise<JsonValue>>([
      ["list", (): JsonValue | Promise<JsonValue> => lists.shift() ?? LISTED],
      ["status", (): JsonValue => statusReply(SEAT, "idle")],
    ]),
  );
  const listsAsked = (): number => daemon.asked.filter((verb) => verb === "list").length;
  await withTop(daemon, { intervalMs: 20 }, async (tty) => {
    await until(() => listsAsked() === 2, "a reading under way");
    tty.type("\r");
    await until(() => tty.written.some((drawing) => drawing.startsWith(OPENED)), "the view's return");
    await until(() => tty.written.at(-1)?.includes(SEAT) === true, "the view drawn again");
    // The status goes out on the connection a second reading would have used first.
    tty.type("s");
    await until(() => daemon.asked.includes("status"), "the status asked for");
    expect(listsAsked()).toBe(2);
    held.resolve(LISTED);
    await until(() => tty.written.at(-1)?.includes("declaration") === true, "the held reading's end");
  });
});
