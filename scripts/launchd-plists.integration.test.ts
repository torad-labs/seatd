import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "../packages/host/src/_platform-tests.ts";
import { runToEnd, withTree } from "./_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/**
 * The launchd agents in packaging/launchd (.dev/plans/macos-support, milestone 15): what each key says, and each job's
 * one line of /bin/sh run for real against a stand-in program in a home folder under /tmp. They are data, so this runs
 * on every platform; on a Mac, plutil, Apple's own reader, reads each one too.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const PACKAGING = Bun.fileURLToPath(new URL("../packaging/launchd/", import.meta.url));
/** The exit a job's line ends with when its program is not installed: sysexits' EX_CONFIG. */
const NOT_INSTALLED = 78;
const COMMENT = /<!--[\s\S]*?-->/gu;
const ENTITY = /&(?<name>amp|lt|gt);/gu;
const ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
]);
const PROGRAM_ARGUMENTS =
  /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/bin\/sh<\/string>\s*<string>-c<\/string>\s*<string>(?<line>[^<]*)<\/string>\s*<\/array>/u;

/** A plist's text, less its comments, which carry no value. */
async function plistOf(label: string): Promise<string> {
  return (await Bun.file(`${PACKAGING}${label}.plist`).text()).replace(COMMENT, "");
}

/** The element that follows `<key>name</key>`, as written, such as `<true/>` or `<integer>2</integer>`. */
function keyValue(plist: string, name: string): string | undefined {
  const value = new RegExp(
    `<key>${name}</key>\\s*(?<value><[a-z]+/>|<(?<tag>string|integer)>[^<]*</\\k<tag>>)`,
    "u",
  );
  return value.exec(plist)?.groups?.value;
}

/** The one line of /bin/sh a job runs, as /bin/sh is given it: `/bin/sh -c <line>` is all of ProgramArguments. */
function lineOf(plist: string): string {
  const line = PROGRAM_ARGUMENTS.exec(plist)?.groups?.line;
  if (line === undefined) {
    throw new Error("ProgramArguments is not /bin/sh, -c and one line");
  }
  return line.replace(ENTITY, (_: string, name: string): string => ENTITIES.get(name) ?? "");
}

/** Each job: its label, the program its line starts, the folder it starts it in under `home`, and its log. */
const JOBS = [
  {
    label: "ai.torad.seatd-holder",
    program: "seatd-holder",
    startsInHome: false,
    log: "holder.log",
    stop: 45,
  },
  { label: "ai.torad.seatd", program: "seatd-daemon", startsInHome: true, log: "daemon.log", stop: 30 },
  { label: "ai.torad.seatd-web", program: "seatd-web", startsInHome: true, log: "web.log", stop: undefined },
  {
    label: "ai.torad.seatd-workflows",
    program: "seatd-workflows",
    startsInHome: true,
    log: "workflows.log",
    stop: undefined,
  },
] as const;

/** A program in place of the release's, which says its pid, folder and words, and writes a line to standard error. */
const STAND_IN = ["#!/bin/sh", 'echo "pid=$$ cwd=$(pwd -P) args=$*"', "echo to-standard-error >&2", ""].join(
  "\n",
);

/** Writes the stand-in as `program` in the home folder's ~/.local/lib/seatd. */
async function install(home: string, program: string): Promise<void> {
  const path = `${home}/.local/lib/seatd/${program}`;
  await Bun.write(path, STAND_IN);
  await runToEnd(["chmod", "0755", path], { cwd: home });
}

/** Runs a job's line as launchd runs it: from `/`, with launchd's PATH and the job's variables, in the home `home`. */
async function runLine(line: string, home: string): Promise<{ readonly exit: number; readonly pid: number }> {
  // Environment names are the shell's, so they are entries rather than object keys.
  const env = Object.fromEntries([
    ["HOME", home],
    ["PATH", "/usr/bin:/bin:/usr/sbin:/sbin"],
    ["SEATD_WEB_ORIGIN", "http://127.0.0.1:8789"],
  ]);
  const child = Bun.spawn(["/bin/sh", "-c", line], { cwd: "/", env, stdout: "ignore", stderr: "ignore" });
  return { exit: await child.exited, pid: child.pid };
}

function folderOf(job: (typeof JOBS)[number], home: string): string {
  if (job.startsInHome) {
    return home;
  }
  return "/";
}

describe("each launchd agent's startup policy and launch", () => {
  for (const job of JOBS) {
    test(`${job.label} restarts on failure, rotating ${job.log} when a missing install is fixed`, async () => {
      const plist = await plistOf(job.label);
      expect(keyValue(plist, "Label")).toBe(`<string>${job.label}</string>`);
      expect(keyValue(plist, "RunAtLoad")).toBe("<true/>");
      expect(keyValue(plist, "SuccessfulExit")).toBe("<false/>");
      expect(keyValue(plist, "ThrottleInterval")).toBe("<integer>2</integer>");
      // launchd must wait out the holder's 14 s stop and the daemon's 15 s drain.
      let watchdog: string | undefined;
      if (job.program === "seatd-daemon") {
        watchdog = "<string>60000000</string>";
      }
      expect(plist.includes("WATCHDOG_USEC")).toBe(watchdog !== undefined);
      expect(keyValue(plist, "WATCHDOG_USEC")).toBe(watchdog);
      expect(keyValue(plist, "ExitTimeOut")).toBe(job.stop && `<integer>${job.stop}</integer>`);
      await withTree({ "home-of-the-test": "" }, async (home) => {
        const line = lineOf(plist);
        const path = `${home}/.local/state/seatd/${job.log}`;
        expect((await runLine(line, home)).exit).toBe(NOT_INSTALLED);
        const missing = await Bun.file(path).text();
        expect(missing).toContain(`launchd found no program at ${home}/.local/lib/seatd/${job.program}`);
        expect(missing).toContain(`copy the release's files into ${home}/.local/lib/seatd`);

        await install(home, job.program);
        const run = await runLine(line, home);
        expect(run.exit).toBe(0);
        expect(await Bun.file(`${path}.1`).text()).toBe(missing);
        const log = await Bun.file(path).text();
        // exec: the program's pid is the one launchd started, so its signals and its exit status are the program's.
        let args = "";
        if (job.program === "seatd-web") {
          args = "serve --public-origin http://127.0.0.1:8789";
        }
        expect(log).toBe(`pid=${run.pid} cwd=${folderOf(job, home)} args=${args}\nto-standard-error\n`);
      });
    });
  }
});

describe("the daemon's log", () => {
  test("with SEATD_ROOT set, a restart rotates the log in that root only", async () => {
    await withTree({ "home-of-the-test": "" }, async (home) => {
      await install(home, "seatd-daemon");
      const line = `SEATD_ROOT="$HOME/elsewhere"; ${lineOf(await plistOf("ai.torad.seatd"))}`;
      const first = await runLine(line, home);
      const second = await runLine(line, home);

      const path = `${home}/elsewhere/daemon.log`;
      expect(await Bun.file(`${path}.1`).text()).toContain(`pid=${first.pid} `);
      const last = await Bun.file(path).text();
      expect(last).toContain(`pid=${second.pid} `);
      expect(last).toContain("to-standard-error");
      expect(last).not.toContain(`pid=${first.pid} `);
      expect(await Bun.file(`${home}/.local/state/seatd/daemon.log`).exists()).toBe(false);
    });
  });
});

testsOn("darwin", () => {
  describe("the launchd agents, read by macOS", () => {
    test("plutil, Apple's own reader, takes each plist", async () => {
      for (const job of JOBS) {
        const path = `${PACKAGING}${job.label}.plist`;
        const lint = await runToEnd(["plutil", "-lint", path], { cwd: "/" });
        expect(`${lint.stdout}${lint.stderr}`.trim()).toBe(`${path}: OK`);
        expect(lint.exit).toBe(0);
      }
    });
  });
});
