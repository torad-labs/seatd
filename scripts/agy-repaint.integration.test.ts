import { afterAll, expect, jest, test } from "bun:test";
import { endOwned, owning } from "../apps/pipe/src/acp/_acp-owned-processes.ts";
import { parseClaudeArgs } from "../apps/pipe/src/acp/acp-args.policy.ts";
import { DirectHooks } from "../apps/pipe/src/drivers/agy/agy-direct-hooks.service.ts";
import { InteractiveAgy } from "../apps/pipe/src/drivers/agy/agy-interactive.adapter.ts";
import { agyRosterOf } from "../apps/pipe/src/drivers/agy/agy-roster.policy.ts";
import type { Dispatch, Observation } from "../apps/pipe/src/stream/operation.types.ts";
import { RioScreen } from "../packages/screen-engine/src/rio-screen.ts";

afterAll(endOwned);

const grid = { cols: 112, rows: 35 };
const pickerDeadline = 10_000;
const border = "─".repeat(grid.cols);
const footer = "? for shortcuts   Gemini Helium · low";
const editor = [border, ">", border, footer].join("\n");
const clear = "\x1b[2;1H\x1b[J";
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

function setup(screen: RioScreen, events: Observation[], writes: string[]): InteractiveAgy {
  const dir = "/fixture";
  const adapter = new InteractiveAgy({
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
  const endpoint: object = adapter;
  if (!("routes" in endpoint && endpoint.routes instanceof DirectHooks)) {
    throw new Error("Missing Desktop review endpoint");
  }
  endpoint.routes.configure({ prompts: ["check"], reviews: [], instructions: "", omitted: [] });
  endpoint.routes.cwd = dir;
  const roster = agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)");
  Object.assign(adapter, { roster, screen, term: { write: (key: string) => writes.push(key) } });
  return adapter;
}

async function redraw(endpoint: object, bytes?: Uint8Array): Promise<void> {
  if (!("redraw" in endpoint && typeof endpoint.redraw === "function")) {
    throw new Error("Missing terminal redraw");
  }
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

const prompt = "\x1b[3;1H";
const text = "Sample";
const published = ["/model", `\x1b[200~${text}\x1b[201~\r`];
const controls = [
  "\x1b[1;1Hlive task status",
  "\x1b[1;1Hnew task running",
  "\x1b[3;1H\x1b[3;2H\x1b[0m\x1b]0;title\x07",
  `${prompt}\x1b[2K${prompt}>`,
  `${prompt}>\x1b[5;1H?`,
  `${prompt}\x1b]0;>${footer}\x07`,
  `\x1b[5;1H\x1b[2K\x1b[5;1H${footer}`,
];

function repaint(mode: string): string {
  if (mode === "erase") {
    return clear + restore;
  }
  return restore;
}

for (const timing of ["early", "late"]) {
  test.each(["erase", "split", "overwrite"])(
    `same idle editor after picker timeout, ${timing} approval, %s`,
    async (mode) => {
      const initial = await terminalOutput(`live task status\n${editor}`);
      const unrelated = await Promise.all(controls.map(terminalOutput));
      const erase = await terminalOutput(clear);
      const paint = await terminalOutput(repaint(mode));
      const events: Observation[] = [];
      const writes: string[] = [];
      const screen = new RioScreen({ ...grid, scrollback: 0, libraryPath: Bun.env.SEATD_SCREEN_LIBRARY });
      const adapter = setup(screen, events, writes);
      jest.useFakeTimers();
      try {
        await redraw(adapter, initial);
        expect(adapter.dispatch({ kind: "submit", id: "input", parts: [text] })).toBe("transferring");
        await tick();
        expect(adapter.dispatch({ kind: "selectModel", id: "pick", model: "gemini-4-neon" })).toBe(
          "requested",
        );
        const answers: string[] = [];
        const beforeApproval: string[] = [];
        if (timing === "early") {
          beforeApproval.push(...writes);
          answers.push(approve(adapter, events));
          await tick();
        }
        jest.advanceTimersByTime(pickerDeadline);
        await redraw(adapter);
        for (const bytes of unrelated) {
          await redraw(adapter, bytes);
          expect(writes).toEqual(["/model"]);
        }
        const before = screen.frame();
        if (mode === "split") {
          await redraw(adapter, erase);
        }
        expect(writes).toEqual(["/model"]);
        await redraw(adapter, paint);
        expect(screen.frame()).toBe(before);

        if (timing === "late") {
          beforeApproval.push(...writes);
          answers.push(approve(adapter, events));
          await tick();
        }
        expect(answers).toEqual(["answered"]);
        expect(beforeApproval).toEqual(["/model"]);
        expect(writes).toEqual(published);
        await redraw(adapter, paint);
        expect(writes).toEqual(published);
        expect(events.filter((event) => event.id === "pick")).toEqual([
          { kind: "unavailable", id: "pick", reason: "uncertain" },
        ]);
      } finally {
        jest.useRealTimers();
        Object.assign(adapter, { term: undefined });
        adapter.close();
        await adapter.ended;
      }
    },
  );
}
