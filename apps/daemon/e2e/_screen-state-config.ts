import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { paint, screenStateScene, spawnFixture, stateOf } from "./_screen-state.ts";

const PROMPT_PATTERN = /(?:^|\n)> (?<input>[^\n]*)\nfooter$/u;
const DIM = "\u001b[2m";
const RESET = "\u001b[0m";
const TIMEOUT_MS = 60_000;
const COMPOSER = `> ${DIM}hint${RESET}\nfooter`;
const READY = `READY\n\n${COMPOSER}`;
const AFTER = `AFTER A TURN\n\n${COMPOSER}`;

function profiles(context: string | undefined, patch: Readonly<Record<string, unknown>> = {}): string {
  let restContext: { readonly source: string; readonly flags: string } | undefined;
  if (context !== undefined) {
    restContext = { source: context, flags: "u" };
  }
  return JSON.stringify([
    {
      provider: "codex",
      screenState: {
        placeholder: { source: "^hint$", flags: "u" },
        rules: [
          {
            state: "prompt",
            pattern: { source: PROMPT_PATTERN.source, flags: "u" },
            requiresEmpty: true,
            restContext,
            ...patch,
          },
        ],
      },
    },
  ]);
}

function activeProfiles(context: unknown, state = "menu"): string {
  return JSON.stringify([
    {
      provider: "codex",
      screenState: {
        placeholder: { source: "^hint$", flags: "u" },
        defaultContext: context,
        rules: [{ state, pattern: { source: PROMPT_PATTERN.source, flags: "u" } }],
      },
    },
  ]);
}

function testRestContext(cleanups: ReturnType<typeof createCleanups>): void {
  test(
    "whole-prefix rest context, reload and invalid-file retention on supplied and live frames",
    async () => {
      const frames = [
        READY,
        COMPOSER,
        `unexplained\n${READY}`,
        `READY\nunexplained\n\n${COMPOSER}`,
        "READY\n\n> hint\nfooter",
        AFTER,
        READY,
      ];
      const { home, daemon } = await screenStateScene(cleanups, frames);
      const path = `${home.rootDir}/harness-profiles.json`;
      await Bun.write(path, profiles("READY\\n"));
      await daemon.root.signals.reload();
      await spawnFixture(daemon);
      for (const [index, stdin] of frames.slice(0, -1).entries()) {
        let expected = "unknown";
        if (index === 0) {
          expected = "prompt";
        }
        expect(await stateOf(daemon, ["--provider", "codex"], { stdin })).toBe(expected);
        await paint(daemon);
        expect(await stateOf(daemon, ["--seat", "fixture"])).toBe(expected);
      }
      await Bun.write(path, profiles("AFTER A TURN\\n"));
      await daemon.root.signals.reload();
      expect(await stateOf(daemon, ["--provider", "codex"], { stdin: READY })).toBe("unknown");
      expect(await stateOf(daemon, ["--provider", "codex"], { stdin: AFTER })).toBe("prompt");
      expect(await stateOf(daemon, ["--seat", "fixture"])).toBe("prompt");
      // The live frame now has the wrong context. Bad configurations must not make it typeable.
      await paint(daemon);
      expect(await stateOf(daemon, ["--seat", "fixture"])).toBe("unknown");
      const invalidFiles = [
        profiles(undefined),
        profiles("["),
        profiles("READY\\n", {
          selection: { pattern: { source: "[" }, selectedCapture: "s", ordinalCapture: "n", first: 1 },
        }),
        profiles("READY\\n", { numbers: [{ capture: "n", min: -1 }] }),
      ];
      for (const invalid of invalidFiles) {
        await Bun.write(path, invalid);
        await daemon.root.signals.reload();
        expect(await stateOf(daemon, ["--provider", "codex"], { stdin: READY })).toBe("unknown");
        expect(await stateOf(daemon, ["--provider", "codex"], { stdin: AFTER })).toBe("prompt");
        expect(await stateOf(daemon, ["--seat", "fixture"])).toBe("unknown");
      }
    },
    TIMEOUT_MS,
  );
}

function testDefaultContext(cleanups: ReturnType<typeof createCleanups>): void {
  test(
    "default prefix context reloads for active states and invalid values retain the last good catalog",
    async () => {
      const { home, daemon } = await screenStateScene(cleanups, [READY]);
      const path = `${home.rootDir}/harness-profiles.json`;
      await spawnFixture(daemon);
      await paint(daemon);
      for (const [context, ready, after] of [
        ["AFTER A TURN\\n", "unknown", "menu"],
        ["READY\\n", "menu", "unknown"],
      ] as const) {
        await Bun.write(path, activeProfiles({ source: context, flags: "u" }));
        await daemon.root.signals.reload();
        expect(await stateOf(daemon, ["--provider", "codex"], { stdin: READY })).toBe(ready);
        expect(await stateOf(daemon, ["--provider", "codex"], { stdin: AFTER })).toBe(after);
        expect(await stateOf(daemon, ["--seat", "fixture"])).toBe(ready);
      }
      expect(await stateOf(daemon, ["--provider", "codex"], { stdin: `extra\n${READY}` })).toBe("unknown");
      for (const invalid of [{ source: "[" }, { source: "READY\\n", flags: "g" }, false]) {
        await Bun.write(path, activeProfiles(invalid, "working"));
        await daemon.root.signals.reload();
        expect(await stateOf(daemon, ["--provider", "codex"], { stdin: READY })).toBe("menu");
        expect(await stateOf(daemon, ["--provider", "codex"], { stdin: AFTER })).toBe("unknown");
        expect(await stateOf(daemon, ["--seat", "fixture"])).toBe("menu");
      }
    },
    TIMEOUT_MS,
  );
}

/** Register command-level tests; neither classification nor profile validation internals are imported. */
export function testScreenStateConfiguration(): void {
  describe("screenState configured context over public commands", () => {
    const cleanups = createCleanups();
    afterEach(cleanups.runAll);
    testRestContext(cleanups);
    testDefaultContext(cleanups);
  });
}
