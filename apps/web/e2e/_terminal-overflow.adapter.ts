import { TerminalView } from "../src/browser/terminal-view.adapter.ts";

/*
 * The page side of terminal-view-overflow.e2e.test.ts: the real TerminalView over the real xterm, driven from the
 * browser's own task so that what xterm has parsed is exactly what the page has yielded for. The test bundles this
 * file and loads it in Chrome beside an element naming the scenario to run; the scenario's outcome is written to
 * the page as JSON for the test to read.
 */

const CHUNK_CHARACTERS = 65_536;
/** More than a window holds, so a view that never refuses is stopped and the count shows it. */
const MOST_CHUNKS_TRIED: number = 64;
const ANIMATION_FRAMES = 2;
const DRAIN_MS = 20_000;
const ROUNDS = 6;
const IN_FLIGHT_ROUNDS = 3;
const RECONNECTS_IN_FLIGHT = 5;
const META = {
  viewportPaint: "complete",
  viewportInput: { col: 0, row: 0, mouseEncoding: "legacy" },
} as const;

/** A view on the page and how many times it has refused a write. */
interface Pane {
  readonly view: TerminalView;
  overflows: number;
}

function openPane(): Pane {
  const element = document.querySelector("#app");
  if (!(element instanceof HTMLElement)) {
    throw new Error("The page has no #app element.");
  }
  const pane: Pane = {
    overflows: 0,
    view: new TerminalView({
      element,
      isControl: false,
      onInput: (): void => undefined,
      onResize: (): void => undefined,
      onOverflow: (): void => {
        pane.overflows += 1;
      },
    }),
  };
  return pane;
}

/** Whether the view took the chunk. */
function takes(pane: Pane, text: string, isPainted: boolean): boolean {
  const before = pane.overflows;
  if (isPainted) {
    pane.view.write(text, META);
  } else {
    pane.view.write(text);
  }
  return pane.overflows === before;
}

/** Writes whole chunks until the view refuses one, without yielding; how many it accepted. */
function fillWindow(pane: Pane): number {
  const chunk = "a".repeat(CHUNK_CHARACTERS);
  for (let accepted = 0; accepted < MOST_CHUNKS_TRIED; accepted += 1) {
    if (!takes(pane, chunk, false)) {
      return accepted;
    }
  }
  return MOST_CHUNKS_TRIED;
}

async function paintedBeforeDeadline(view: TerminalView): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const refused = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(() => reject(new Error("the accepted writes never drained")), DRAIN_MS);
  });
  try {
    await Promise.race([view.painted(), refused]);
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * Waits until xterm has parsed everything accepted so far, then writes one character on a new stream; whether the
 * view accepted it.
 */
async function drainThenWriteOne(pane: Pane): Promise<boolean> {
  // An empty write costs nothing and is finished only after every write before it.
  pane.view.write("", META);
  await paintedBeforeDeadline(pane.view);
  // A new stream has a new first paint, so the probe character is itself waited out.
  pane.view.beginStream();
  const isAccepted = takes(pane, "z", true);
  await paintedBeforeDeadline(pane.view);
  return isAccepted;
}

/** Overflow, reconnect on the same view, drain, and write again, round after round. */
async function overflowRounds(pane: Pane): Promise<unknown> {
  const accepted: number[] = [];
  const afterDrain: boolean[] = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    pane.view.beginStream();
    accepted.push(fillWindow(pane));
    afterDrain.push(await drainThenWriteOne(pane));
  }
  return { accepted, afterDrain };
}

/**
 * Reconnects several times in one page task, so xterm finishes none of what it accepted and each reconnect begins
 * with the earlier streams' writes outstanding; the streams share one window.
 */
async function reconnectsInFlight(pane: Pane): Promise<unknown> {
  const accepted: number[] = [];
  const afterDrain: boolean[] = [];
  for (let round = 0; round < IN_FLIGHT_ROUNDS; round += 1) {
    let total = 0;
    for (let reconnect = 0; reconnect < RECONNECTS_IN_FLIGHT; reconnect += 1) {
      pane.view.beginStream();
      total += fillWindow(pane);
    }
    accepted.push(total);
    afterDrain.push(await drainThenWriteOne(pane));
  }
  return { accepted, afterDrain };
}

/** Paints a screen, reconnects, paints another, and reads what the page shows. */
async function healthyPane(pane: Pane): Promise<unknown> {
  for (const text of ["first screen\r\n", "after reconnect\r\n"]) {
    pane.view.beginStream();
    pane.view.write(text, META);
    await paintedBeforeDeadline(pane.view);
  }
  // The DOM renderer draws on the animation frames after xterm has parsed the text.
  for (let frame = 0; frame < ANIMATION_FRAMES; frame += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  return { overflows: pane.overflows, shown: document.querySelector(".xterm-rows")?.textContent ?? "" };
}

const SCENARIOS: Readonly<Record<string, (pane: Pane) => Promise<unknown>>> = {
  overflowRounds,
  reconnectsInFlight,
  healthyPane,
};

async function run(): Promise<void> {
  const name = document.querySelector("#app")?.getAttribute("data-scenario") ?? "";
  const result = document.createElement("pre");
  result.id = "result";
  const scenario = SCENARIOS[name];
  const pane = openPane();
  try {
    if (scenario === undefined) {
      throw new Error(`No scenario is named ${name}.`);
    }
    result.textContent = JSON.stringify({ ok: true, result: await scenario(pane) });
  } catch (error: unknown) {
    result.textContent = JSON.stringify({ ok: false, error: String(error) });
  } finally {
    pane.view.dispose();
  }
  document.body.append(result);
}

await run();
