import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readStyledScreenResult } from "@seatd/protocol/verb-styled-screen";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { frame, paint, screenStateScene, spawnFixture, verdictOf } from "./_screen-state.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
// The CLI checks the same completed capture in screen-state.e2e.test.ts; use the wire for every clipping.
const CLIPPING_TIMEOUT_MS = 120_000;
const WORKING_DURATIONS = ["1", "9", "60", "3600", "999999"] as const;

/** Every left/right clipping of actual active headings, without inventing another blacklist. */
async function clippedHeadings(): Promise<readonly string[]> {
  const headings = [
    ["working", "• Working"],
    ["question", "  Question"],
    ["approval", "  Would"],
    ["menu", "  Select"],
  ] as const;
  const fragments = new Set<string>(["unrecognized current UI", "[partial redraw]"]);
  for (const [name, prefix] of headings) {
    const header = (await frame(name, "txt")).split("\n").find((row) => row.startsWith(prefix));
    if (header === undefined) {
      throw new Error(`capture has no active heading: ${name}`);
    }
    for (let at = 1; at < header.length; at += 1) {
      fragments.add(header.slice(at));
      fragments.add(header.slice(0, at));
    }
  }
  return [...fragments].filter((fragment) => fragment.trim() !== "");
}

async function partialRedraws(): Promise<string[]> {
  const frames: string[] = [];
  const headings = await clippedHeadings();
  for (const name of ["initial", "completed"]) {
    const original = await frame(name);
    const composer = original.lastIndexOf("›");
    if (composer < 0) {
      throw new Error("capture has no composer");
    }
    for (const fragment of headings) {
      frames.push(
        `${original.slice(0, composer)}${fragment}\n[partial redraw]\n\n${original.slice(composer)}`,
      );
    }
  }
  return frames;
}

async function restCases(): Promise<{ text: string; expected: string }[]> {
  const completed = await frame("completed");
  const reply = "Synthetic fixture response complete.";
  const working = (await frame("working", "txt")).split("\n").find((row) => row.startsWith("• Working ("));
  const user =
    completed.lastIndexOf("\n", completed.indexOf("Reply with the synthetic fixture response.")) + 1;
  if (working === undefined || user <= 0 || !completed.includes(reply)) {
    throw new Error("owned captures lack the working row or completed exchange");
  }
  const heading = working.slice("• ".length);
  const firstCut = "Working (".length;
  const statuses = new Set([
    ...Array.from({ length: heading.length - firstCut + 1 }, (_, index) =>
      heading.slice(0, firstCut + index),
    ),
    ...WORKING_DURATIONS.map((seconds) => `Working (${seconds}s • esc to interrupt)`),
  ]);
  const cases = [
    { text: completed, expected: "prompt" },
    { text: completed.slice(user), expected: "prompt" },
    {
      text: completed.replace(reply, `The previous status was ${heading}.`),
      expected: "prompt",
    },
    {
      text: completed.replace("Reply with the synthetic fixture response.", heading),
      expected: "prompt",
    },
  ];
  for (const base of [completed, completed.slice(user)]) {
    for (const status of statuses) {
      cases.push({ text: base.replace(reply, status), expected: "unknown" });
    }
  }
  for (const text of await partialRedraws()) {
    cases.push({ text, expected: "unknown" });
  }
  return cases;
}

test(
  "only intact rest context reaches prompt; working rows and clipped active UI stay unknown across screen sources",
  async () => {
    const cases = await restCases();
    const { daemon, recording } = await screenStateScene(
      cleanups,
      cases.map(({ text }) => text),
    );
    await spawnFixture(daemon);
    for (const { text: stdin, expected } of cases) {
      expect(await verdictOf(daemon, { provider: "codex", frame: stdin }), stdin).toBe(expected);
      await paint(daemon);
      const before = recording.typedInto("fixture").slice();
      expect(await verdictOf(daemon, { seat: "fixture" }), stdin).toBe(expected);
      const styled = unwrap(
        await daemon.host.call("readStyledScreen", {
          args: { seat: "fixture" },
          read: readStyledScreenResult,
        }),
      );
      expect(await verdictOf(daemon, { provider: "codex", frame: styled.text }), stdin).toBe(expected);
      expect(recording.typedInto("fixture"), stdin).toEqual(before);
    }
  },
  CLIPPING_TIMEOUT_MS,
);
