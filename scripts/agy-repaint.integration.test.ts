import { afterAll, expect, test } from "bun:test";
import { endOwned, owning } from "../apps/pipe/src/acp/_acp-owned-processes.ts";
import { parseClaudeArgs } from "../apps/pipe/src/acp/acp-args.policy.ts";
import { InteractiveAgy } from "../apps/pipe/src/drivers/agy/agy-interactive.adapter.ts";
import { agyRosterOf } from "../apps/pipe/src/drivers/agy/agy-roster.policy.ts";
import type { Dispatch, Observation } from "../apps/pipe/src/stream/operation.types.ts";
import { TerminalView } from "../packages/host/src/linux/terminal-view.adapter.ts";
import { DEFAULT_LIBRARY_PATH } from "../packages/screen-engine/src/rio-screen-library.ts";

afterAll(endOwned);

const grid = { cols: 112, rows: 35 };
const border = "─".repeat(grid.cols);
const footer = "? for shortcuts   Gemini Helium · low";
const editor = [border, ">", border, footer].join("\n");
const restore = `\x1b[2;1H${editor}`;
const tick = (): Promise<void> => new Promise<void>((resolve) => process.nextTick(resolve));

async function terminalOutput(payload: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const eof = Promise.withResolvers<void>();
  const source = owning(
    Bun.spawn(["printf", "%s", payload], {
      env: {},
      terminal: {
        ...grid,
        exit: (): void => eof.resolve(),
        data: (_term: Bun.Terminal, bytes: Uint8Array): void => {
          chunks.push(new Uint8Array(bytes));
        },
      },
    }),
  );
  try {
    if ((await source.exited) !== 0) {
      throw new Error("PTY output failed");
    }
    await eof.promise;
    return new Uint8Array(Bun.concatArrayBuffers(chunks));
  } finally {
    source.terminal?.close();
  }
}

function openView(): TerminalView {
  return new TerminalView({ ...grid, libraryPath: Bun.env.SEATD_SCREEN_LIBRARY ?? DEFAULT_LIBRARY_PATH });
}

function setup(screen: TerminalView, events: Observation[], writes: string[]): InteractiveAgy {
  const dir = "/fixture";
  const standard = { folder: dir, library: "" };
  const adapter = new InteractiveAgy({
    start: (): never => {
      throw new Error("This scene starts no program");
    },
    standard,
    binary: "",
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
    model: "gemini-helium",
    effort: "low",
    prefix: "claude-antigravity--",
    log: (): undefined => undefined,
    witness: {
      dir,
      binDir: dir,
      generation: "1",
      origin: { bootId: undefined, pidDomain: undefined },
      close: (): undefined => undefined,
    },
  });
  adapter.bind((event) => events.push(event));
  adapter.routes.configure({ prompts: ["check"], reviews: [], instructions: "", omitted: [] });
  adapter.routes.cwd = dir;
  const roster = agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)");
  Object.assign(adapter, { roster, screen, term: { write: (key: string) => writes.push(key) } });
  return adapter;
}

async function redraw(endpoint: InteractiveAgy, bytes?: Uint8Array): Promise<void> {
  endpoint.redraw(bytes);
  await tick();
}

function approve(adapter: InteractiveAgy, events: Observation[]): Dispatch {
  const review = events.find((event) => event.kind === "promptReview");
  if (!review) {
    throw new Error("Missing prompt review");
  }
  return adapter.dispatch({ kind: "hostReply", id: review.id, result: { decision: "approve" } });
}

const text = "Sample";

const begin = "\x1b[?2026h";
const end = "\x1b[?2026l";

test("only native synchronized-output queries receive a terminal answer", async () => {
  const csi = "\x1b[";
  const query = `${csi}?2026$p`;
  const other = `${csi}6n${csi}?2027$p`;
  const queries = await terminalOutput(`${other}${query}${query}${csi}?2026;2$y`);
  const writes: string[] = [];
  using screen = openView();
  const adapter = setup(screen, [], writes);
  try {
    for (const byte of queries) {
      await redraw(adapter, Uint8Array.of(byte));
    }
    expect(writes).toEqual(["\x1b[?2026;2$y", "\x1b[?2026;2$y"]);
  } finally {
    Object.assign(adapter, { term: undefined });
    adapter.close();
    await adapter.ended;
  }
});

test("an input waiting for the editor is typed when a synchronized drawing of it ends, never on a part of one", async () => {
  const initial = await terminalOutput("live task status");
  const paint = await terminalOutput(begin + restore + end);
  const events: Observation[] = [];
  const writes: string[] = [];
  const typed = [`\x1b[200~${text}\x1b[201~\r`];
  using screen = openView();
  const adapter = setup(screen, events, writes);
  try {
    await redraw(adapter, initial);
    expect(adapter.dispatch({ kind: "submit", id: "input", parts: [text] })).toBe("transferring");
    await tick();
    expect(approve(adapter, events)).toBe("answered");
    await tick();
    // Approved, with no editor on the screen to type in.
    expect(writes).toEqual([]);
    for (const byte of paint.subarray(0, -1)) {
      await redraw(adapter, Uint8Array.of(byte));
      expect(writes).toEqual([]);
    }
    await redraw(adapter, paint.subarray(-1));
    expect(writes).toEqual(typed);
    // The same drawing again types nothing more.
    await redraw(adapter, paint);
    expect(writes).toEqual(typed);
  } finally {
    Object.assign(adapter, { term: undefined });
    adapter.close();
    await adapter.ended;
  }
});

test("disconnect during prompt review reports the pending review to its original caller", async () => {
  const initial = await terminalOutput(`live task status\n${editor}`);
  const events: Observation[] = [];
  const writes: string[] = [];
  const adapter = setup(openView(), events, writes);
  try {
    await redraw(adapter, initial);
    adapter.dispatch({ kind: "submit", id: "input", parts: [text] });
    await tick();
    expect(events.some((e) => e.kind === "promptReview")).toBe(true);
    Object.assign(adapter, { term: undefined });
    adapter.close();
    await adapter.ended;
    expect(events.filter((e) => e.id === "input")).toMatchObject([
      { kind: "unavailable", reason: "review_disconnected" },
    ]);
    expect(writes).toEqual([]);
  } finally {
    adapter.finish();
  }
});
