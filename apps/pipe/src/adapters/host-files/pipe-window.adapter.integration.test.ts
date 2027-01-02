import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { testsOn } from "@seatd/host/_platform-tests";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { outputBytesOf } from "../../stream/_recorded-output.ts";
import { until } from "./_managed-launch.ts";
import { inFolder, journalsIn, launch } from "./_seatless-launch.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

/*
 * A launch that shows its program's windows, as its starter sees it. The recorder stands at the edge: what it does with
 * the screen is macOS's, so a script takes its place here and says what it was asked. The real one is held by
 * scripts/build-window.integration.test.ts.
 */

const EXIT = 7;
const USAGE = 2;
const NOT_STARTED = 127;
const NOT_ALLOWED = 77;
const RUNNABLE = 0o755;
const PROGRAM_KEY = "CFBundleExecutable";
const REQUEST = '{"type":"tree","id":1}\n';

interface Told {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

function script(path: string, lines: readonly string[]): string {
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"));
  chmodSync(path, RUNNABLE);
  return path;
}

/** Says what it was asked, then each request it is given. It ends before the program does, and lets that end. */
function recorderIn(root: string): string {
  return script(`${root}/recorder`, [
    'if [ "$1" = --check ]; then exit 0; fi',
    'printf \'{"type":"picture","asked":"%s"}\\n\' "$*"',
    "cat",
    `: > '${root}/over'`,
  ]);
}

async function told(
  program: readonly string[],
  ask: { readonly root: string; readonly flags: readonly string[]; readonly recorder: string },
): Promise<Told> {
  const child = launch(program, {
    root: ask.root,
    flags: ask.flags,
    env: { [SEATD_VARIABLE.windowRecorder.current]: ask.recorder },
  });
  child.stdin.write(REQUEST);
  await child.stdin.end();
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
}

test.each([
  [["--window"], "--fps 5", { fps: 5, hasAccessibility: false }],
  [["--accessibility", "--fps", "30"], "--fps 30 --accessibility", { fps: 30, hasAccessibility: true }],
])(
  "%p gives the recorder's lines as the output, the caller's to the recorder, and the program's own exit",
  async (flags, asked, window) => {
    await inFolder(async (root) => {
      const program = `echo said; echo worse >&2; while [ ! -e '${root}/over' ]; do sleep 0.1; done; exit ${EXIT}`;
      const { code, out, err } = await told(["/bin/sh", "-c", program], {
        root,
        flags,
        recorder: recorderIn(root),
      });

      const [journal = ""] = journalsIn(root);
      const frames = openPipeJournalReader(`${root}/pipes/${journal}`).reader.after(0);
      const own = frames.filter((frame) => frame.kind === "process" && frame.coverage === "partial");
      expect(own).toMatchObject([
        { event: "started", window },
        { event: "exited", code: EXIT, window },
      ]);
      const [pid] = own.map((frame) => frame.kind === "process" && frame.pid);
      expect(out).toBe(`{"type":"picture","asked":"--of ${pid} ${asked}"}\n${REQUEST}`);
      expect(new TextDecoder().decode(outputBytesOf(frames, "stdout"))).toBe(out);
      expect(err.split("\n").sort()).toEqual(["", "said", "worse"]);
      expect(code).toBe(EXIT);
    });
  },
);

/** What the launch's journal says of input that nothing took, once it says so. */
function notTaken(root: string): string | undefined {
  const [journal = ""] = journalsIn(root);
  const frames = openPipeJournalReader(`${root}/pipes/${journal}`).reader.after(0);
  const gap = frames.find((frame) => frame.kind === "gap" && frame.stream === "stdin");
  if (gap?.kind === "gap") {
    return gap.detail;
  }
  return undefined;
}

/** Shows windows until the program `$2` is gone, as the real one does, and says so last. */
const UNTIL_GONE = ['while kill -0 "$2" 2>/dev/null; do sleep 0.1; done', "echo last"];

test("the program's end, or a stop of the launcher's whole group, cuts nothing of what the recorder still says", async () => {
  await inFolder(async (root) => {
    const ready = `${root}/ready`;
    const recorder = script(`${root}/recorder`, [
      'if [ "$1" = --check ]; then exit 0; fi',
      `while [ ! -e '${ready}' ]; do sleep 0.1; done`,
      "echo first",
      ...UNTIL_GONE,
    ]);
    const env = { [SEATD_VARIABLE.windowRecorder.current]: recorder };
    const ended = launch(["/bin/sh", "-c", `: > '${ready}'; exit ${EXIT}`], {
      root,
      flags: ["--window", "--end-with", String(process.pid)],
      env,
      isGroupLeader: true,
    });
    expect(await new Response(ended.stdout).text()).toBe("first\nlast\n");
    expect(await ended.exited).toBe(EXIT);

    rmSync(ready);
    const program = `trap 'exit ${EXIT}' TERM; : > '${ready}'; while :; do sleep 0.1; done`;
    const stopped = launch(["/bin/sh", "-c", program], {
      root,
      flags: ["--window", "--group-stops"],
      env,
      isGroupLeader: true,
    });
    const reader = stopped.stdout.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    Bun.spawnSync(["kill", "-TERM", "--", `-${stopped.pid}`]);
    const last = new TextDecoder().decode((await reader.read()).value);
    expect([first, last]).toEqual(["first\n", "last\n"]);
    expect(await stopped.exited).toBe(EXIT);
  });
});

test("a recorder that is killed leaves the program running, and what is asked afterwards is recorded as not taken", async () => {
  await inFolder(async (root) => {
    const over = `${root}/over`;
    const recorder = script(`${root}/recorder`, [
      'if [ "$1" = --check ]; then exit 0; fi',
      "echo first",
      "kill -KILL $$",
    ]);
    const child = launch(["/bin/sh", "-c", `while [ ! -e '${over}' ]; do sleep 0.1; done; exit ${EXIT}`], {
      root,
      flags: ["--window"],
      env: { [SEATD_VARIABLE.windowRecorder.current]: recorder },
    });
    // Its journal is there by the time it says anything.
    expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toBe("first\n");
    const refusal = await until(() => {
      // Written again until the recorder's end was seen: what it was sent before that is its to miss.
      child.stdin.write(REQUEST);
      return notTaken(root);
    });
    expect(refusal).toContain("seatd-window");
    writeFileSync(over, "");
    expect(await child.exited).toBe(EXIT);
  });
});

test("a host that cannot show windows starts nothing, and says why", async () => {
  await inFolder(async (root) => {
    const ran = `${root}/ran`;
    const refusing = script(`${root}/refusing`, [
      'echo "allow it in System Settings" >&2',
      `exit ${NOT_ALLOWED}`,
    ]);
    for (const [recorder, reason] of [
      [refusing, "allow it in System Settings"],
      [`${root}/nowhere`, "for macOS only"],
    ] as const) {
      const { code, out, err } = await told(["/usr/bin/touch", ran], { root, flags: ["--window"], recorder });
      expect(err).toContain(reason);
      expect(out).toBe("");
      expect(code).toBe(NOT_STARTED);
    }
    expect(existsSync(ran)).toBe(false);
  });
});

test("windows in a way no launch can show them are refused, and nothing is started", async () => {
  await inFolder(async (root) => {
    const ran = `${root}/ran`;
    const recorder = recorderIn(root);
    const refused = [
      ["--window", "--tty"],
      ["--window", "--no-input"],
      ["--fps", "0"],
      ["--fps", "61"],
      ["--fps", "fast"],
    ].map(async (flags) => (await told(["/usr/bin/touch", ran], { root, flags, recorder })).code);
    expect(new Set(await Promise.all(refused))).toEqual(new Set([USAGE]));
    expect(existsSync(ran)).toBe(false);
  });
});

testsOn("darwin", () => {
  test("an application is started by the program in its folder, with the launch's arguments", async () => {
    await inFolder(async (root) => {
      const app = `${root}/An Example.app`;
      mkdirSync(`${app}/Contents/MacOS`, { recursive: true });
      const plist = ["<plist>", "<dict>", `<key>${PROGRAM_KEY}</key>`, "<string>Run Me</string>", "</dict>"];
      writeFileSync(`${app}/Contents/Info.plist`, [...plist, "</plist>"].join("\n"));
      script(`${app}/Contents/MacOS/Run Me`, [`echo "$0 $1"; exit ${EXIT}`]);
      for (const named of [app, `${app}/`]) {
        const child = launch([named, "opened"], { root });
        expect(await new Response(child.stdout).text()).toBe(`${app}/Contents/MacOS/Run Me opened\n`);
        expect(await child.exited).toBe(EXIT);
      }
    });
  });
});
