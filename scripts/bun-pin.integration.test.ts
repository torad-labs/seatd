import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd, withTree } from "./_temp-tree.ts";
import { bunPinOf, UNPINNED_EXIT } from "./bun-pin.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/*
 * The Bun pin is the bun line of the root .tool-versions, and every script that fetches or chooses a Bun reads it
 * through scripts/bun-pin.sh: the release build, the check machine and the real-Claude turn-inbox run. A tree whose
 * file names no bun is refused by each of them, never built or run under whatever bun is first on PATH, and the line
 * reads as asdf and mise read it. The build and the check, which a Bun already runs, read it through bun-pin.ts, held
 * to the same table, and refuse to run on any Bun but the one it names.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const SCRIPTS = Bun.fileURLToPath(new URL(".", import.meta.url));
const READER = `${SCRIPTS}bun-pin.sh`;
const REFUSED = 64;
const NO_PIN = 1;
/** What the reader says on stderr when the tree names no Bun: the file it read, by its absolute path. */
const NO_PIN_SAID = /^no bun pin in \/.+\/\.tool-versions\n$/u;

/** What the reader printed and how it exited, for a tree whose .tool-versions holds `toolVersions`, or that has none. */
function pinOf(toolVersions: string | undefined): Promise<{ stdout: string; stderr: string; exit: number }> {
  const files: Record<string, string> = { "scratch/.keep": "" };
  if (toolVersions !== undefined) {
    files[".tool-versions"] = toolVersions;
  }
  return withTree(files, (tree) => runToEnd(["sh", READER, tree], { cwd: tree }));
}

describe("bun-pin.sh and bun-pin.ts read the bun line as asdf and mise do", () => {
  const read: ReadonlyArray<readonly [string, string]> = [
    ["a plain line", "bun 1.4.5\n"],
    ["tabs and spaces around the version, and no newline at the end", "\tbun \t 1.4.5  "],
    ["a comment after the version", "bun 1.4.5 # the pin, since milestone 13\n"],
    ["a comment touching the version", "bun 1.4.5#pin\n"],
    [
      "comment lines, blank lines and other tools around it",
      "# toolchain\n\nnode 22.1.0\n  # bun 1.0.0\nbun 1.4.5\n",
    ],
    ["Windows line ends", "node 22\r\nbun 1.4.5\r\n"],
    ["a fallback version after the first", "bun 1.4.5 1.4.4\n"],
  ];
  for (const [what, text] of read) {
    test(`${what}: the first version`, async () => {
      expect(await pinOf(text)).toEqual({ stdout: "1.4.5\n", stderr: "", exit: 0 });
      expect(bunPinOf(text)).toBe("1.4.5");
    });
  }

  const none: ReadonlyArray<readonly [string, string | undefined]> = [
    ["no .tool-versions", undefined],
    ["no bun line", "node 22.1.0\n"],
    ["a bun line that is only a comment", "# bun 1.4.5\n"],
    ["a bun line with no version", "bun\n"],
    ["a bun line whose version is a comment", "bun # 1.4.5\n"],
    ["a tool whose name only starts with bun", "bunx 1.4.5\n"],
  ];
  for (const [what, text] of none) {
    test(`${what}: no pin, said`, async () => {
      const { stdout, stderr, exit } = await pinOf(text);
      expect(exit).toBe(NO_PIN);
      expect(stdout).toBe("");
      expect(stderr).toMatch(NO_PIN_SAID);
      expect(bunPinOf(text ?? "")).toBeUndefined();
    });
  }
});

describe("a tree with no bun pin is refused by every script that picks a Bun", () => {
  // Each runs from a tree holding the scripts it needs and a .tool-versions with no bun line, which it reads first.
  const cases: ReadonlyArray<readonly [string, readonly string[], Readonly<Record<string, string>>]> = [
    ["build-pinned.sh", ["scripts/build-pinned.sh"], {}],
    [
      "remote-check.sh",
      ["scripts/remote-check.sh"],
      { "scripts/check-machine/Dockerfile": "FROM scratch\n" },
    ],
    ["turn-inbox-real-claude.sh", ["scripts/turn-inbox-real-claude.sh"], {}],
  ];
  for (const [name, command, extra] of cases) {
    test(`${name} refuses, naming the missing pin`, async () => {
      const script = await Bun.file(`${SCRIPTS}${name}`).text();
      const reader = await Bun.file(READER).text();
      const files = {
        ".tool-versions": "node 22.1.0\n",
        [`scripts/${name}`]: script,
        "scripts/bun-pin.sh": reader,
        ...extra,
      };
      await withTree(files, async (tree) => {
        const run = await runToEnd(["bash", ...command], { cwd: tree });
        expect(run.exit).toBe(REFUSED);
        expect(run.stderr).toContain(`no bun pin in ${tree}/.tool-versions`);
      });
    });
  }
});

/** A version no Bun has, so the tree pins a Bun other than the one running the test. */
const OTHER_PIN = "0.0.1";
const REPOSITORY = Bun.fileURLToPath(new URL("..", import.meta.url));
/** What the build and the check load before they read the pin: their scripts and the files those import. */
const SCRIPT_SOURCES = [
  "scripts/*.ts",
  "scripts/lint-scope/*.ts",
  "apps/{cli,pipe,web}/package.json",
  "packages/screen-engine/src/rio-screen*.ts",
  "packages/protocol/src/seatd-variables.ts",
];

/** The command a refusal gives to install the pin, as CONTRIBUTING.md's first step gives it. */
const INSTALL_PIN = `install Bun ${OTHER_PIN}: curl -fsSL https://bun.sh/install | bash -s "bun-v${OTHER_PIN}"`;

/** This checkout's build and check, with a .tool-versions that pins another Bun than the one running the test. */
async function treePinningAnotherBun(): Promise<Record<string, string>> {
  const files: Record<string, string> = { ".tool-versions": `bun ${OTHER_PIN}\n` };
  for (const pattern of SCRIPT_SOURCES) {
    for await (const path of new Bun.Glob(pattern).scan({ cwd: REPOSITORY, onlyFiles: true })) {
      if (!path.endsWith(".test.ts")) {
        files[path] = await Bun.file(`${REPOSITORY}${path}`).text();
      }
    }
  }
  return files;
}

describe("the build and the check run on the pinned Bun or not at all", () => {
  test("a build on another Bun builds nothing, names both Buns, and says how to install the pinned one", async () => {
    await withTree(await treePinningAnotherBun(), async (tree) => {
      const run = await runToEnd([process.execPath, "scripts/build.ts", "--out", `${tree}/out`], {
        cwd: tree,
      });

      expect(run.exit).toBe(UNPINNED_EXIT);
      expect(run.stderr).toContain(`build refused: this is Bun ${Bun.version}`);
      expect(run.stderr).toContain(`pins Bun ${OTHER_PIN}`);
      expect(run.stderr).toContain(INSTALL_PIN);
      expect(run.stderr).toContain("then run it on that Bun: ~/.bun/bin/bun scripts/build.ts");
      expect(await Bun.file(`${tree}/out/seatd`).exists()).toBe(false);
    });
  });

  test("a check on another Bun runs no step, names both Buns, and says how to install the pinned one", async () => {
    await withTree(await treePinningAnotherBun(), async (tree) => {
      const run = await runToEnd([process.execPath, "scripts/check.ts"], { cwd: tree });

      expect(run.exit).toBe(UNPINNED_EXIT);
      expect(run.stderr).toContain(`check refused: this is Bun ${Bun.version}`);
      expect(run.stderr).toContain(`pins Bun ${OTHER_PIN}`);
      expect(run.stderr).toContain(INSTALL_PIN);
      expect(run.stderr).toContain("then run it on that Bun: ~/.bun/bin/bun scripts/check.ts");
      expect(run.stdout).not.toContain("ok    ");
      expect(run.stdout).not.toContain("FAIL  ");
    });
  });
});

describe("the Bun's types are the pinned Bun's", () => {
  test("package.json's @types/bun is the version .tool-versions pins, so the types describe the Bun that runs", async () => {
    const manifest: unknown = await Bun.file(`${REPOSITORY}package.json`).json();
    const pin = bunPinOf(await Bun.file(`${REPOSITORY}.tool-versions`).text());

    expect(pin).toBeString();
    expect(manifest).toMatchObject({ devDependencies: { "@types/bun": pin } });
  });
});
