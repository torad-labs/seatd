import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import { readStyledScreenResult } from "@seatd/protocol/verb-styled-screen";
import { createCleanups } from "./_cleanups.ts";
import { jsonOf, seatdAt, TOKEN_HEX_LENGTH } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import {
  CAPTURED_STATES,
  frame,
  paint,
  screenStateScene,
  spawnFixture,
  stateOf,
  verdictOf,
} from "./_screen-state.ts";
import { partialUiFrames } from "./_screen-state-ambiguity.ts";
import { testScreenStateConfiguration } from "./_screen-state-config.ts";
import { contextCases, restContextCases } from "./_screen-state-context.ts";
import { dialogCases } from "./_screen-state-dialogs.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TIMEOUT_MS = 60_000;

testScreenStateConfiguration();

test(
  "raw plain/ANSI stdin and live styled evidence share conservative actual Codex verdicts",
  async () => {
    const { home, daemon, recording } = await screenStateScene(cleanups);
    await spawnFixture(daemon);
    for (const [name, expected] of CAPTURED_STATES) {
      const ansi = await frame(name);
      expect(await stateOf(daemon, ["--provider", "codex"], { stdin: ansi }), name).toBe(expected);
      let plainExpected: string = expected;
      if (expected === "prompt") {
        plainExpected = "unknown";
      }
      expect(await stateOf(daemon, ["--provider", "codex"], { stdin: await frame(name, "txt") }), name).toBe(
        plainExpected,
      );
      await paint(daemon);
      const before = recording.typedInto("fixture").slice();
      expect(await stateOf(daemon, ["--seat", "fixture"]), name).toBe(expected);
      const styled = unwrap(
        await daemon.host.call("readStyledScreen", {
          args: { seat: "fixture" },
          read: readStyledScreenResult,
        }),
      );
      expect(await stateOf(daemon, ["--provider", "codex"], { stdin: styled.text })).toBe(expected);
      expect(recording.typedInto("fixture")).toEqual(before);
    }
    // The earlier prompt verdict did not acquire a continuing input lock.
    const typed = await seatdAt(home.rootDir, [
      "type",
      "fixture",
      "--json",
      "--",
      "explicit synthetic input",
    ]);
    expect(typed.exitCode).toBe(0);
    expect(recording.typedInto("fixture").join("")).toContain("explicit synthetic input");
  },
  TIMEOUT_MS,
);

test(
  "malformed, truncated, history, conflicting and unsupported frames never permit input",
  async () => {
    const { daemon } = await screenStateScene(cleanups);
    const initial = await frame("initial");
    const typed = await frame("typed");
    const invalid = [
      "",
      "\u001b[",
      `${initial}\u001b[`,
      "unsupported\n$ ",
      initial.slice(0, initial.indexOf("Ask Codex to do anything")),
      initial.replace("Ask Codex to do anything", "   "),
      `${initial}\u001b[38;2m`,
      `${initial}\u001b[8m`,
      `${initial}\u0000`,
      `${initial}\u001b[1A`,
      `${(await frame("question", "txt")).trimEnd()}\n${(await frame("approval", "txt")).trimEnd()}`,
    ];
    for (const name of ["working", "question", "approval", "menu"]) {
      const history = (await frame(name, "txt"))
        .split("\n")
        .map((row) => `    | ${row}`)
        .join("\n");
      invalid.push(`Assistant transcript excerpt:\n${history}\nEnd excerpt.\n${typed}`);
    }
    for (const stdin of invalid) {
      expect(await stateOf(daemon, ["--provider", "codex"], { stdin })).toBe("unknown");
    }
    expect(await stateOf(daemon, ["--provider", "no-profile"], { stdin: initial })).toBe("unknown");
  },
  TIMEOUT_MS,
);

test(
  "intervening redraw lines cannot hide truncated working, question, approval or menu UI",
  async () => {
    const initial = await frame("initial");
    const composer = initial.slice(initial.indexOf("›")).trimEnd();
    const interrupted = [
      `• Working (0s • esc to interru\n[partial redraw]\n\n${composer}`,
      `• Working (\n\n[partial redraw]\n[another line]\n\n${composer}`,
      `• Working (0s • esc to interrupt)\n[partial redraw]\n\n${composer}`,
      ...(await partialUiFrames(composer)),
    ];
    const frames = [initial, ...interrupted];
    const { daemon, recording } = await screenStateScene(cleanups, frames);
    await spawnFixture(daemon);
    for (const [index, stdin] of frames.entries()) {
      let expected = "unknown";
      if (index === 0) {
        expected = "prompt";
      }
      expect(await verdictOf(daemon, { provider: "codex", frame: stdin }), stdin).toBe(expected);
      await paint(daemon);
      const before = recording.typedInto("fixture").slice();
      expect(await verdictOf(daemon, { seat: "fixture" })).toBe(expected);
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
  TIMEOUT_MS,
);

test(
  "malformed dialogs and uncertain current-UI context stay unknown on both public paths",
  async () => {
    const cases = [...(await dialogCases()), ...(await contextCases()), ...(await restContextCases())];
    const { daemon, recording } = await screenStateScene(
      cleanups,
      cases.map((entry) => entry.text),
    );
    await spawnFixture(daemon);
    for (const entry of cases) {
      expect(await verdictOf(daemon, { provider: "codex", frame: entry.text }), entry.name).toBe(
        entry.expected,
      );
      await paint(daemon);
      const before = recording.typedInto("fixture").slice();
      expect(await verdictOf(daemon, { seat: "fixture" }), entry.name).toBe(entry.expected);
      expect(recording.typedInto("fixture")).toEqual(before);
    }
  },
  TIMEOUT_MS,
);

test(
  "SIGHUP changes both paths without restart; invalid rules keep the last good catalog",
  async () => {
    const { home, daemon } = await screenStateScene(cleanups);
    await spawnFixture(daemon);
    await paint(daemon);
    const initial = await frame("initial");
    const observe = async (expected: string): Promise<void> => {
      expect(await stateOf(daemon, ["--seat", "fixture"])).toBe(expected);
      expect(await stateOf(daemon, ["--provider", "codex"], { stdin: initial })).toBe(expected);
    };
    await observe("prompt");
    const path = `${home.rootDir}/harness-profiles.json`;
    await Bun.write(path, JSON.stringify([{ provider: "codex", screenState: { rules: [] } }]));
    await daemon.root.signals.reload();
    await observe("unknown");
    await Bun.write(
      path,
      JSON.stringify([
        {
          provider: "codex",
          screenState: { rules: [{ state: "menu", pattern: { source: "[\\s\\S]+" } }] },
        },
      ]),
    );
    await daemon.root.signals.reload();
    await observe("menu");
    await Bun.write(
      path,
      JSON.stringify([
        { provider: "codex", screenState: { rules: [{ state: "prompt", pattern: { source: ".*" } }] } },
      ]),
    );
    await daemon.root.signals.reload();
    await observe("menu");
    await Bun.file(path).delete();
    await daemon.root.signals.reload();
    await observe("prompt");
    expect(unwrap(await daemon.host.alive("fixture")).isAlive).toBe(true);
  },
  TIMEOUT_MS,
);

test(
  "the new command retains authentication, attach scope and exclusive argument forms",
  async () => {
    const { home, daemon } = await screenStateScene(cleanups);
    for (const source of [[], ["--seat", "fixture", "--provider", "codex"]]) {
      const run = await seatdAt(home.rootDir, ["screenState", ...source, "--json"]);
      expect(run.exitCode).toBe(2);
      expect(jsonOf(run)).toMatchObject({ ok: false, command: "screenState" });
    }
    const oversized = await seatdAt(home.rootDir, ["screenState", "--provider", "codex", "--json"], {
      stdin: "x".repeat(MAX_FRAME_BYTES + 1),
    });
    expect(oversized.exitCode).not.toBe(0);
    expect(jsonOf(oversized).ok).toBe(false);
    const badToken = await seatdAt(home.rootDir, ["screenState", "--seat", "fixture", "--json"], {
      env: [["SEATD_SEAT_TOKEN", "f".repeat(TOKEN_HEX_LENGTH)]],
    });
    expect(badToken.exitCode).not.toBe(0);
    expect(jsonOf(badToken).ok).toBe(false);
    await spawnFixture(daemon);
    await paint(daemon);
    const minted = unwrap(await daemon.host.mintAttachToken("fixture"));
    const asAttach = { env: [["SEATD_SEAT_TOKEN", minted.token]] } as const;
    // Existing attach tokens cannot acquire additional observational verbs or address other seats.
    const denied = await seatdAt(home.rootDir, ["screenState", "--seat", "elsewhere", "--json"], asAttach);
    expect(denied.exitCode).not.toBe(0);
    expect(jsonOf(denied)).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  },
  TIMEOUT_MS,
);
