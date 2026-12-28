import { expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import { isDialogShowing } from "#features/harnesses/pane-dialog.policy.ts";
import { INPUT_UNAVAILABLE, readInputLine } from "#features/submit/input-line.policy.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";

/** Every entry in a host's heads directory at November 16, 2026, including its canonical head. */
const HEADS = [
  "claude",
  "claude-bonsai",
  "claude-bonsai-second",
  "claude-bonsai-vast",
  "claude-deepseek",
  "claude-glml53",
  "claude-grok",
  "claude-kimi",
  "claude-muse",
  "claudeor",
  "claudex",
];

/** The columns of the screen Claude Code 2.1.326 drew its scrolled box on, November 16, 2026. */
const SCROLLED_COLUMNS = 80;

/** A rule across the screen, opening with `label` when there is one. */
function ruleOf(label = ""): string {
  return `${label}${"─".repeat(SCROLLED_COLUMNS - label.length)}`;
}

function catalogWith(...profiles: readonly unknown[]): HarnessCatalog {
  const result = harnessCatalogFrom(JSON.stringify(profiles));
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.value;
}

test("every installed head path reads the Claude composer without clearing transcript or accepting typed suggestions", () => {
  const catalog = catalogWith();
  const factory = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: 0 });
  for (const head of HEADS) {
    const profile = catalog.profileOfLaunch({ executable: `/any/heads/${head}`, isShell: false });
    expect(profile?.provider).toBe("claude");
    expect(profile?.inputBox).toBeDefined();
    const suggestion = "Check the synthetic result";
    for (const [words, expected] of [
      [suggestion, suggestion],
      [`\u001b[2m${suggestion}\u001b[22m`, ""],
    ] as const) {
      using screen = factory.create({ cols: 100, rows: 12 });
      screen.feed(
        new TextEncoder().encode(
          `Synthetic transcript stays\r\n───────────────────────── demo ─────\r\n❯ ${words}\r\n────────────────────────────────────────`,
        ),
      );
      const input = readInputLine(screen.frame(), {
        box: profile?.inputBox,
        readCells: () => screen.cells(),
      });
      expect(input).toBe(expected);
    }
    expect(isDialogShowing("Enter to confirm", profile?.heldPasteDialogs ?? [])).toBe(true);
    expect(isDialogShowing("❯ 1. Yes, proceed\n  2. No", profile?.heldPasteDialogs ?? [])).toBe(true);
  }
});

test("the shipped Claude profile reads a box scrolled past its text's start as the text's last rows", () => {
  const profile = catalogWith().profileOfLaunch({ executable: "/any/heads/claude", isShell: false });
  const factory = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: 0 });
  // Claude Code 2.1.326 at 80 columns, seen November 16, 2026: no prompt row, and the top rule counts
  // the rows above what the box shows.
  const scrolled = [
    "Synthetic transcript stays",
    ruleOf("─── ↑ 4 more "),
    "  the fifth row of the synthetic message",
    "  and its last row",
    ruleOf(),
    "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ];
  // A rule that only resembles the count, or rows drawn without the indent, are no scrolled box.
  const unlike = [
    scrolled.with(1, ruleOf("─── ↑ more ")),
    scrolled.with(2, "the fifth row of the synthetic message"),
  ];
  // The rows it shows may start on a blank line between the text's paragraphs.
  const paragraph = [...scrolled.slice(0, 2), "", ...scrolled.slice(2)];
  for (const [rows, expected] of [
    [scrolled, "the fifth row of the synthetic message\nand its last row"],
    [paragraph, "the fifth row of the synthetic message\nand its last row"],
    ...unlike.map((frame) => [frame, INPUT_UNAVAILABLE] as const),
  ] as const) {
    using screen = factory.create({ cols: SCROLLED_COLUMNS, rows: scrolled.length + 2 });
    screen.feed(new TextEncoder().encode(rows.join("\r\n")));
    const input = readInputLine(screen.frame(), {
      box: profile?.inputBox,
      readCells: () => screen.cells(),
    });
    expect(input).toBe(expected);
  }
});

test("executable aliases are reloadable data, never wildcard recognition or launch authority", () => {
  const catalog = catalogWith({
    provider: "claude",
    executableAliases: ["new-head"],
    inputBox: { prompt: "λ" },
  });
  expect(catalog.profileOfLaunch({ executable: "/opt/new-head", isShell: false })?.inputBox?.prompt).toBe(
    "λ",
  );
  expect(catalog.profileOfLaunch({ executable: "/opt/claudex", isShell: false })).toBeUndefined();
  expect(catalog.profileOfLaunch({ executable: "/opt/claude-unknown", isShell: false })).toBeUndefined();
  expect(catalog.profileOfLaunch({ executable: "/opt/new-head", isShell: true })).toBeUndefined();
  expect(catalog.profileOf("new-head")).toBeUndefined();
  expect(catalog.allowlist).toEqual(["claude", "codex", "agy"]);
  expect(catalog.profileOf("claude")?.warnings).toEqual([]);
  expect(
    catalogWith({ provider: "claude", executableAliases: null }).profileOfLaunch({
      executable: "/opt/claudex",
      isShell: false,
    }),
  ).toBeUndefined();
});

test("a dedicated wrapper profile overrides a shared UI alias without renaming the canonical program", () => {
  const catalog = catalogWith({
    provider: "claudex",
    executable: "claudex",
    inputBox: { rule: "=", prompt: ">", indent: 0 },
  });
  expect(catalog.profileOfLaunch({ executable: "/opt/claudex", isShell: false })?.inputBox?.prompt).toBe(">");
  expect(catalog.profileOfLaunch({ executable: "/opt/claude", isShell: false })?.inputBox?.prompt).toBe("❯");
});

test("malformed and multiply-owned executable aliases refuse configuration", () => {
  for (const aliases of ["head", ["bad/name"], ["-flag"], ["same", "same"], [false]]) {
    expect(harnessCatalogFrom(JSON.stringify([{ provider: "claude", executableAliases: aliases }])).ok).toBe(
      false,
    );
  }
  const conflict = harnessCatalogFrom(
    JSON.stringify([
      { provider: "claude", executableAliases: ["shared-head"] },
      { provider: "codex", executableAliases: ["shared-head"] },
    ]),
  );
  expect(conflict).toMatchObject({ ok: false, error: expect.stringContaining("shared-head") });
});
