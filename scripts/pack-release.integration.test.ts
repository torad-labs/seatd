import { describe, expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { testsOn } from "../packages/host/src/_platform-tests.ts";
import { RUNNING_BUN_ENV, runToEnd, setUp, withTree } from "./_temp-tree.ts";
import { withVariable } from "./environment.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/**
 * The release packer, run for real over a build folder a test writes under /tmp. The name it is given comes from a
 * command line, so what matters is what that name can reach: the archive it makes, and nothing the packer removes.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const PACKER = Bun.fileURLToPath(new URL("pack-release.sh", import.meta.url));
const REFUSED = 64;

/** A build's folder: its programs, the screen library, and a staging folder the build left behind, which is no part of a release. */
const BUILD: Readonly<Record<string, string>> = {
  "out/libseatd_screen.so": "library\n",
  "out/seatd": "daemon\n",
  "out/seat": "client\n",
  "out/staging/object.o": "left over\n",
  "out/seatd-pipe": "#!/bin/sh\nexit 0\n",
  "keep/sentinel": "still here\n",
};

async function listing(archive: string): Promise<string[]> {
  const run = await runToEnd(["tar", "-tzf", archive], { cwd: "/" });
  return run.stdout.split("\n").filter((line) => line !== "");
}

describe("pack-release.sh", () => {
  test("packs the build under its archive name with a matching checksum", async () => {
    const name = "seatd-abc-linux-x86_64";
    // The archive's top-level name must never be used as a scratch directory in either place.
    await withTree({ ...BUILD, [`packed/${name}`]: "an earlier file\n" }, async (tree) => {
      await setUp(["mv", "out", name], { cwd: tree });
      const run = await runToEnd([PACKER, `${tree}/${name}`, name, `${tree}/packed`], { cwd: tree });
      expect(run.exit, run.stderr).toBe(0);
      expect(await Bun.file(`${tree}/${name}/seatd`).text()).toBe("daemon\n");
      expect(await Bun.file(`${tree}/packed/${name}`).text()).toBe("an earlier file\n");
      expect((await listing(`${tree}/packed/${name}.tar.gz`)).sort((a, b) => a.localeCompare(b))).toEqual([
        `${name}/`,
        `${name}/libseatd_screen.so`,
        `${name}/LICENSE`,
        `${name}/seat`,
        `${name}/seatd`,
        `${name}/seatd-pipe`,
        `${name}/THIRD_PARTY_NOTICES.md`,
      ]);
      const check = await runToEnd(["sha256sum", "-c", `${name}.tar.gz.sha256`], { cwd: `${tree}/packed` });
      expect(check.exit).toBe(0);
      const left = await runToEnd(["ls", `${tree}/packed`], { cwd: tree });
      expect(left.stdout.split("\n").filter((line) => line !== "")).toEqual([
        name,
        `${name}.tar.gz`,
        `${name}.tar.gz.sha256`,
      ]);
    });
  });
});

test("ships the workflow and pipe applets as links but the slim pipe as a standalone executable", async () => {
  await withTree(
    {
      "out/libseatd_screen.so": "library\n",
      "out/seatd": "#!/bin/sh\nexit 0\n",
      "outside/exec": "#!/bin/sh\nexit 1\n",
      "unpacked-full/.keep": "",
      "unpacked-slim/.keep": "",
    },
    async (tree) => {
      await setUp(["chmod", "+x", "out/seatd", "outside/exec"], { cwd: tree });
      await setUp(["ln", "-s", "seatd", "out/seat"], { cwd: tree });
      await setUp(["ln", "-s", "seatd", "out/seatd-pipe"], { cwd: tree });
      await setUp(["ln", "-s", "seatd", "out/seatd-workflows"], { cwd: tree });
      const run = await runToEnd([PACKER, "out", "seatd-full", "packed", "seatd-pipe-slim"], { cwd: tree });
      expect(run.exit, run.stderr).toBe(0);
      await setUp(["tar", "-xzf", "packed/seatd-full.tar.gz", "-C", "unpacked-full"], { cwd: tree });
      await setUp(["tar", "-xzf", "packed/seatd-pipe-slim.tar.gz", "-C", "unpacked-slim"], { cwd: tree });
      const link = await runToEnd(["readlink", "unpacked-full/seatd-full/seatd-pipe"], { cwd: tree });
      expect(link).toEqual({ stdout: "seatd\n", stderr: "", exit: 0 });
      const workflows = await runToEnd(["readlink", "unpacked-full/seatd-full/seatd-workflows"], {
        cwd: tree,
      });
      expect(workflows).toEqual({ stdout: "seatd\n", stderr: "", exit: 0 });
      expect((await runToEnd(["test", "!", "-L", "unpacked-slim/seatd-pipe"], { cwd: tree })).exit).toBe(0);
      expect((await runToEnd(["./unpacked-slim/seatd-pipe"], { cwd: tree })).exit).toBe(0);
    },
  );
});

test("refuses a slim pipe archive when out/seatd-pipe is a symlink pointing outside seatd, whatever CDPATH names", async () => {
  await withTree(
    {
      "out/libseatd_screen.so": "library\n",
      "out/seatd": "#!/bin/sh\nexit 0\n",
      "outside/exec": "#!/bin/sh\nexit 0\n",
      "shadow/out/seatd": "x\n",
    },
    async (tree) => {
      await setUp(["chmod", "+x", "out/seatd", "outside/exec"], { cwd: tree });
      await setUp(["ln", "-s", "../outside/exec", "out/seatd-pipe"], { cwd: tree });
      // A folder of the same name on CDPATH whose seatd-pipe does link to seatd: the check must read the real one.
      await setUp(["ln", "-s", "seatd", "shadow/out/seatd-pipe"], { cwd: tree });
      const env = withVariable(RUNNING_BUN_ENV, ["CDPATH", `${tree}/shadow`]);
      const run = await runToEnd([PACKER, "out", "seatd-full", "packed", "seatd-pipe-slim"], {
        cwd: tree,
        env,
      });
      expect(run.exit).toBe(REFUSED);
      expect((await runToEnd(["test", "-e", "packed"], { cwd: tree })).exit).toBe(1);
    },
  );
});

test("refuses a slim pipe archive without the screen library, which the pipe reads a terminal with", async () => {
  const { "out/libseatd_screen.so": _library, ...without } = BUILD;
  await withTree(without, async (tree) => {
    await setUp(["chmod", "+x", "out/seatd-pipe"], { cwd: tree });
    const run = await runToEnd([PACKER, "out", "full", "packed", "slim"], { cwd: tree });
    expect(run.exit).toBe(REFUSED);
    expect(run.stderr).toContain("needs the screen library");
    expect((await runToEnd(["test", "-e", "packed"], { cwd: tree })).exit).toBe(1);
  });
});

const ROOT_IDS = /^\S+\s+(?:\d+\s+)?0(?:\/|\s+)0\s/u;
const ROOT_NAMES = /^\S+\s+(?:\d+\s+)?root(?:\/|\s+)root\s/u;

function packedMode(line: string): "drwxr-xr-x" | "-rwxr-xr-x" | "-rw-r--r--" {
  if (line.startsWith("d")) {
    return "drwxr-xr-x";
  }
  if (
    line.endsWith("seatd-pipe") ||
    line.endsWith("seatd-window") ||
    line.endsWith("/seatd") ||
    line.endsWith("/seat")
  ) {
    return "-rwxr-xr-x";
  }
  return "-rw-r--r--";
}

test("both archives record neutral owners and fixed file modes, not the builder's metadata", async () => {
  const staged = {
    ...BUILD,
    "out/seatd-window": "recorder\n",
    "out/seatd.service": "service\n",
    "unpacked/.keep": "",
  };
  await withTree(staged, async (tree) => {
    await setUp(["chmod", "0777", "out/seatd-pipe", "out/seatd.service", "out/libseatd_screen.so"], {
      cwd: tree,
    });
    await setUp(["chmod", "0666", "out/seatd"], { cwd: tree });
    await setUp([PACKER, "out", "full", "packed", "slim"], { cwd: tree });
    const slim = "packed/slim.tar.gz";
    expect((await listing(`${tree}/${slim}`)).sort((a, b) => a.localeCompare(b))).toEqual([
      "libseatd_screen.so",
      "LICENSE",
      "seatd-pipe",
      "seatd-window",
      "THIRD_PARTY_NOTICES.md",
    ]);
    await setUp(["tar", "-xzf", slim, "-C", "unpacked"], { cwd: tree });
    expect((await runToEnd(["./unpacked/seatd-pipe"], { cwd: tree })).exit).toBe(0);
    for (const name of ["full", "slim"]) {
      const archive = `packed/${name}.tar.gz`;
      const names = await setUp(["tar", "-tvzf", archive], { cwd: tree });
      for (const line of names.trim().split("\n")) {
        expect(line).toMatch(ROOT_NAMES);
      }
      const ids = await setUp(["tar", "--numeric-owner", "-tvzf", archive], { cwd: tree });
      for (const line of ids.trim().split("\n")) {
        expect(line).toMatch(ROOT_IDS);
        expect(line).toStartWith(packedMode(line));
      }
    }
  });
});

// A legal stem can be made invalid by a leading punctuation mark or a forbidden character anywhere.
const STEM = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,12}$/u);
const INVALID_NAME = fc.oneof(
  fc.tuple(fc.constantFrom(".", "_", "+", "-"), STEM).map(([prefix, stem]) => prefix + stem),
  fc
    .tuple(STEM, fc.constantFrom("/", " ", "\t", "\n", ";", "$", "\\", ":", "*"), STEM)
    .map(([left, bad, right]) => left + bad + right),
);
const UNSAFE_EXAMPLES = [
  "../keep",
  "keep/../out",
  "/tmp",
  "a/b",
  ".",
  "..",
  ".hidden",
  "-rf",
  "has space",
  "semi;colon",
];

test("either archive name must be a safe basename before the packer touches the build or destination", async () => {
  await withTree(BUILD, async (tree) => {
    await setUp(["chmod", "+x", "out/seatd-pipe"], { cwd: tree });
    const out = `${tree}/out`;
    const packed = `${tree}/packed`;
    await fc.assert(
      fc.asyncProperty(INVALID_NAME, async (name) => {
        const full = await runToEnd([PACKER, out, name, packed], { cwd: tree });
        expect(full.exit, name).toBe(REFUSED);
        expect(full.stderr).toContain(`${name} is not an archive name`);
        const slim = await runToEnd([PACKER, out, "seatd", packed, name], { cwd: tree });
        expect(slim.exit, name).toBe(REFUSED);
        expect(slim.stderr).toContain(`${name} is not an archive name`);
        expect(await Bun.file(`${tree}/keep/sentinel`).text()).toBe("still here\n");
        expect(await Bun.file(`${tree}/out/seatd`).text()).toBe("daemon\n");
        expect((await runToEnd(["test", "-e", packed], { cwd: tree })).exit).toBe(1);
      }),
      { examples: UNSAFE_EXAMPLES.map((name): [string] => [name]) },
    );
  });
});

testsOn("darwin", () => {
  describe("pack-release.sh on a Mac", () => {
    test("packs none of the build's extended attributes, so the archive holds the programs alone", async () => {
      await withTree(BUILD, async (tree) => {
        const marked = await runToEnd(["xattr", "-w", "com.apple.provenance", "x", `${tree}/out/seatd`], {
          cwd: tree,
        });
        expect(marked.exit).toBe(0);
        const name = "seatd-abc-darwin-arm64";
        expect((await runToEnd([PACKER, `${tree}/out`, name, `${tree}/packed`], { cwd: tree })).exit).toBe(0);
        const archive = await Bun.file(`${tree}/packed/${name}.tar.gz`).bytes();
        const stream = new TextDecoder("latin1").decode(Bun.gunzipSync(archive));
        expect(stream).not.toContain("xattr.");
        expect(stream).not.toContain("._");
      });
    });
  });
});
