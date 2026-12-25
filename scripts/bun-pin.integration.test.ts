import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd, withTree } from "./_temp-tree.ts";
import { bunPinOf, UNPINNED_EXIT } from "./bun-pin.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/*
 * The Bun pin is the bun line of the root .tool-versions, and every script that fetches or chooses a Bun reads it
 * through scripts/bun-pin.sh: the release build, the check machine and the real-Claude turn-inbox run. A tree whose
 * file names no bun is refused by each of them, never built or run under whatever bun is first on PATH, and the line
 * reads as asdf and mise read it. The build, which a Bun already runs, reads it through bun-pin.ts, held to the same
 * table, and refuses to run on any Bun but the one it names, as `bun run check` does.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const SCRIPTS = Bun.fileURLToPath(new URL(".", import.meta.url));
const READER = `${SCRIPTS}bun-pin.sh`;
const REFUSED = 64;
const NO_PIN = 1;
/** What the reader says on stderr when the tree names no Bun: the file it read, by its absolute path. */
const NO_PIN_SAID = /^no bun pin in \/.+\/\.tool-versions\n$/u;

describe("bun-pin.sh and bun-pin.ts read the bun line as asdf and mise do", () => {
  test("neither a missing file nor a versionless Bun line supplies a pin", async () => {
    await withTree({ "scratch/.keep": "" }, async (tree) => {
      const read = (): ReturnType<typeof runToEnd> => runToEnd(["sh", READER, tree], { cwd: tree });
      expect(bunPinOf("bun # 1.4.5\n")).toBeUndefined();
      const missing = await read();
      expect(missing).toEqual({ stdout: "", stderr: expect.stringMatching(NO_PIN_SAID), exit: NO_PIN });
      await Bun.write(`${tree}/.tool-versions`, "node 22.1.0\nbunx 1.4.5\n# bun 1.4.5\nbun\nbun # 1.4.5\n");
      expect(await read()).toEqual(missing);
    });
  });

  test("the first pin survives CRLF, comments and an unterminated line with a fallback", async () => {
    const tools = "# toolchain\r\n\r\nnode 22.1.0\r\n  # bun 1.0.0\r\nbun 1.4.5\r\n";
    await withTree({ ".tool-versions": tools }, async (tree) => {
      expect(bunPinOf(tools)).toBe("1.4.5");
      const first = await runToEnd(["sh", READER, tree], { cwd: tree });
      expect(first).toEqual({ stdout: "1.4.5\n", stderr: "", exit: 0 });
      await Bun.write(`${tree}/.tool-versions`, "bun 1.4.5#pin\nbun 1.4.4\n");
      expect(bunPinOf(await Bun.file(`${tree}/.tool-versions`).text())).toBe("1.4.5");
      expect(await runToEnd(["sh", READER, tree], { cwd: tree })).toEqual(first);
      await Bun.write(`${tree}/.tool-versions`, "\tbun \t 1.4.5 1.4.4  ");
      expect(bunPinOf(await Bun.file(`${tree}/.tool-versions`).text())).toBe("1.4.5");
      expect(await runToEnd(["sh", READER, tree], { cwd: tree })).toEqual(first);
    });
  });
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
  "apps/{cli,pipe,web,workflows}/package.json",
  "packages/screen-engine/src/rio-screen*.ts",
  "packages/protocol/src/seatd-variables.ts",
];

/** How a refusal says to install the pin: with the version manager that reads the file, never over the person's Bun. */
const INSTALL_PIN = `install Bun ${OTHER_PIN} with the version manager that reads it (mise install, or asdf install bun ${OTHER_PIN})`;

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

describe("the build runs on the pinned Bun or not at all", () => {
  test("a build on another Bun builds nothing, names both Buns and the pin file, and gives the same command back", async () => {
    await withTree(await treePinningAnotherBun(), async (tree) => {
      const run = await runToEnd([process.execPath, "scripts/build.ts", "--out", `${tree}/out`], {
        cwd: tree,
      });

      expect(run.exit).toBe(UNPINNED_EXIT);
      expect(run.stderr).toContain(`build refused: this is Bun ${Bun.version}`);
      expect(run.stderr).toContain(`pins Bun ${OTHER_PIN}`);
      expect(run.stderr).toContain("the pin is the bun line of ");
      expect(run.stderr).toContain(`/.tool-versions: ${INSTALL_PIN}`);
      expect(run.stderr).toContain(`then run the same command on it: bun scripts/build.ts --out ${tree}/out`);
      expect(run.stderr).not.toContain("curl");
      expect(await Bun.file(`${tree}/out/seatd`).exists()).toBe(false);
    });
  });
});

describe("the check runs on the pinned Bun or not at all", () => {
  test("both checks refuse another Bun before their first step, naming both Buns and the command to run again", async () => {
    await withTree(await treePinningAnotherBun(), async (tree) => {
      for (const args of [[], ["--pre-review"]]) {
        const run = await runToEnd([process.execPath, "scripts/check.ts", ...args], { cwd: tree });

        expect(run).toEqual({ stdout: "", stderr: expect.any(String), exit: UNPINNED_EXIT });
        expect(run.stderr).toContain(`check refused: this is Bun ${Bun.version}`);
        expect(run.stderr).toContain(`pins Bun ${OTHER_PIN}`);
        expect(run.stderr).toContain(
          `then run the same command on it: bun ${["scripts/check.ts", ...args].join(" ")}\n`,
        );
      }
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
