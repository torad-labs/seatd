import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readStyledScreenResult } from "@seatd/protocol/verb-styled-screen";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { frame, paint, screenStateScene, spawnFixture, stateOf, verdictOf } from "./_screen-state.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TIMEOUT_MS = 60_000;
/**
 * The 506-frame property asks the public screenState verb 1,518 times, serially. It asked through a CLI process each
 * time until November 18, 2026, which took 82 s of the whole check's 489 in its machine; the CLI's own path is the
 * first test's.
 */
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

test(
  "an actual completed Codex turn is recognized at rest through supplied and live evidence",
  async () => {
    const completed = await frame("completed");
    const { daemon, recording } = await screenStateScene(cleanups, [completed]);
    await spawnFixture(daemon);
    expect(await stateOf(daemon, ["--provider", "codex"], { stdin: completed })).toBe("prompt");
    await paint(daemon);
    const before = recording.typedInto("fixture").slice();
    expect(await stateOf(daemon, ["--seat", "fixture"])).toBe("prompt");
    expect(recording.typedInto("fixture")).toEqual(before);
  },
  TIMEOUT_MS,
);

test(
  "completed exchanges cannot use working-status rows as assistant evidence",
  async () => {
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
      expect(await verdictOf(daemon, { provider: "codex", frame: styled.text })).toBe(expected);
      expect(recording.typedInto("fixture")).toEqual(before);
    }
  },
  CLIPPING_TIMEOUT_MS,
);

test(
  "unaccounted UI between a rest boundary and its composer never becomes prompt",
  async () => {
    const frames: string[] = [];
    for (const name of ["initial", "completed"]) {
      const original = await frame(name);
      const composer = original.lastIndexOf("›");
      if (composer < 0) {
        throw new Error("capture has no composer");
      }
      for (const fragment of await clippedHeadings()) {
        frames.push(
          `${original.slice(0, composer)}${fragment}\n[partial redraw]\n\n${original.slice(composer)}`,
        );
      }
    }
    const { daemon, recording } = await screenStateScene(cleanups, frames);
    await spawnFixture(daemon);
    for (const stdin of frames) {
      expect(await verdictOf(daemon, { provider: "codex", frame: stdin })).toBe("unknown");
      await paint(daemon);
      const before = recording.typedInto("fixture").slice();
      expect(await verdictOf(daemon, { seat: "fixture" })).toBe("unknown");
      const styled = unwrap(
        await daemon.host.call("readStyledScreen", {
          args: { seat: "fixture" },
          read: readStyledScreenResult,
        }),
      );
      expect(await verdictOf(daemon, { provider: "codex", frame: styled.text })).toBe("unknown");
      expect(recording.typedInto("fixture")).toEqual(before);
    }
  },
  CLIPPING_TIMEOUT_MS,
);
