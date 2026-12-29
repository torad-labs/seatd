import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd, setUp, withTree } from "./_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/*
 * scripts/build-pinned.sh on a Mac with Apple silicon, over stand-ins for the host's own programs: in a shell Rosetta 2
 * translates it builds the Mac's own programs, as it does in a native one, and builds Intel ones only when asked (issue
 * 541). A Bun or a Rust an earlier run kept for the other architecture is not the one it builds with.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const PINNED_BUILD = Bun.fileURLToPath(new URL("build-pinned.sh", import.meta.url));
const VERSION = "1.4.5";
const KEPT_BUN = `.toolchain/bun-${VERSION}/bin/bun`;
const KEPT_CARGO = ".toolchain/cargo/bin/cargo";
const KEPT_RUSTC = ".toolchain/cargo/bin/rustc";
const LIBRARY = "packages/screen-engine/native/target/release/libseatd_screen.dylib";

/** The kept Bun: it says what it is, and writes down each other command it is given, one argument a line. */
function bunOf(arch: string): string {
  return `#!/bin/sh
case $1 in
  -p) echo "${VERSION} ${arch}" ;;
  --version) echo "${VERSION}" ;;
  *) printf '%s\\n' "$@" >> "$ASKED" ;;
esac
`;
}

/** What the script exits with when it cannot build what it was asked for. */
const USAGE_REFUSED = 64;

/** The Mac: its shell is translated until `arch -arm64` starts one that is not. Nothing can be downloaded. */
const HOST = {
  "edge/uname":
    '#!/bin/sh\ncase $1 in -s) echo Darwin ;; -m) if [ "$SHELL_IS" = translated ]; then echo x86_64; else echo arm64; fi ;; -n) echo mac ;; esac\n',
  "edge/sysctl": '#!/bin/sh\nif [ "$SHELL_IS" = translated ]; then echo 1; else echo 0; fi\n',
  "edge/arch": '#!/bin/sh\n[ "$1" = -arm64 ] || exit 86\nshift\nSHELL_IS=native exec "$@"\n',
  "edge/xcrun": "#!/bin/sh\necho /usr/bin/cc\n",
  "edge/curl": '#!/bin/sh\nfor last; do :; done\necho "asked for $last" >&2\nexit 22\n',
};

interface Built {
  readonly stderr: string;
  readonly exit: number;
  readonly asked: readonly string[];
  readonly isLibraryKept: boolean;
}

/** Runs the script in a shell of this kind, over a tree that keeps a Bun and a Rust of these architectures. */
async function build(input: {
  readonly shell: "translated" | "native";
  readonly bun: "arm64" | "x64";
  readonly rust?: "aarch64" | "x86_64";
  readonly words: readonly string[];
}): Promise<Built> {
  return await withTree(
    {
      ...HOST,
      [KEPT_BUN]: bunOf(input.bun),
      [KEPT_CARGO]: "#!/bin/sh\n",
      [KEPT_RUSTC]: `#!/bin/sh\necho "host: ${input.rust ?? "aarch64"}-apple-darwin"\n`,
      [LIBRARY]: "built by the kept Rust",
      ".tool-versions": `bun ${VERSION}\n`,
      "packages/screen-engine/native/rust-toolchain.toml": '[toolchain]\nchannel = "1.94.1"\n',
      asked: "",
    },
    async (tree) => {
      await setUp(["chmod", "+x", KEPT_BUN, KEPT_CARGO, KEPT_RUSTC, ...Object.keys(HOST)], { cwd: tree });
      const { stderr, exit } = await runToEnd(["bash", PINNED_BUILD, ...input.words], {
        cwd: tree,
        env: Object.fromEntries([
          ["PATH", `${tree}/edge:/usr/bin:/bin:/usr/sbin:/sbin`],
          ["SHELL_IS", input.shell],
          ["ASKED", `${tree}/asked`],
        ]),
      });
      const asked = (await Bun.file(`${tree}/asked`).text()).replaceAll(tree, "TREE").trim().split("\n");
      return { stderr, exit, asked, isLibraryKept: await Bun.file(`${tree}/${LIBRARY}`).exists() };
    },
  );
}

const INSTALL = ["install", "--frozen-lockfile", "--ignore-scripts"];
const PIPE_BUILD: readonly string[] = [
  ...INSTALL,
  "scripts/build.ts",
  "--out",
  "TREE/dist/rig-build",
  "seatd-pipe",
];

test("both pinned Intel build spellings refuse the same non-Mac host; unknown targets are refused as options", async () => {
  const uname = "#!/bin/sh\ncase $1 in -s) echo Linux ;; -m) echo x86_64 ;; esac\n";
  await withTree({ "edge/uname": uname }, async (tree) => {
    await setUp(["chmod", "+x", "edge/uname"], { cwd: tree });
    const buildFor = (arch: string): ReturnType<typeof runToEnd> =>
      runToEnd(["bash", PINNED_BUILD, "--arch", arch], {
        cwd: tree,
        env: Object.fromEntries([["PATH", `${tree}/edge:/usr/bin:/bin`]]),
      });
    const canonical = await buildFor("darwin-x86_64");
    expect(canonical.exit).toBe(USAGE_REFUSED);
    expect(canonical.stderr).toContain("darwin-x86_64 needs a macOS host");
    expect(await buildFor("darwin-x64")).toEqual(canonical);

    const unknown = await buildFor("darwin-i386");
    expect(unknown.exit).toBe(USAGE_REFUSED);
    expect(unknown.stderr).toContain("not 'darwin-i386'");
  });
});

describe("the pinned build on Apple silicon", () => {
  test("in a translated shell it starts again as the Mac's own and builds what a native shell does", async () => {
    const native = await build({ shell: "native", bun: "arm64", words: ["seatd-pipe"] });
    expect(native).toMatchObject({ exit: 0, asked: PIPE_BUILD });
    expect(native.stderr).not.toContain("Rosetta");

    const translated = await build({ shell: "translated", bun: "arm64", words: ["seatd-pipe"] });
    expect(translated).toMatchObject({ exit: 0, asked: PIPE_BUILD });
    expect(translated.stderr).toContain("Rosetta 2 translates this shell");
  });

  test("an Intel build asked for in a translated shell is still an Intel build", async () => {
    const words = ["--arch", "darwin-x86_64", "--archive", "intel", "seatd-pipe"];
    const { asked } = await build({ shell: "translated", bun: "arm64", words });
    expect(asked).toEqual([
      ...INSTALL,
      "scripts/build.ts",
      "--out",
      "TREE/dist/rig-archive",
      "--archive",
      "intel",
      "--target=bun-darwin-x64",
      "seatd-pipe",
    ]);
  });

  test("a Bun kept by an earlier translated run is fetched again for the Mac's own architecture", async () => {
    const { stderr, exit, asked } = await build({ shell: "native", bun: "x64", words: ["seatd-pipe"] });
    expect(exit).not.toBe(0);
    expect(stderr).toContain("bun-darwin-aarch64.zip");
    expect(asked).toEqual([""]);
  });

  test("a Rust kept by an earlier translated run is fetched again, and what it built is not used", async () => {
    const own = await build({ shell: "native", bun: "arm64", rust: "aarch64", words: [] });
    expect(own).toMatchObject({ exit: 0, isLibraryKept: true });

    const intel = await build({ shell: "native", bun: "arm64", rust: "x86_64", words: [] });
    expect(intel.exit).not.toBe(0);
    expect(intel.stderr).toContain("asked for https://sh.rustup.rs");
    expect(intel).toMatchObject({ asked: [""], isLibraryKept: false });
  });
});
