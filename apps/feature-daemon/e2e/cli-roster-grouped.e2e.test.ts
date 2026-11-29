import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { SEATD_ENTRY } from "./_cli.ts";
import { envOf, hasEscape, stripEscapes } from "./_rich-cli.ts";
import { standInDaemon } from "./_roster-rig.ts";
import { pathsOf, type RosterWorld, rosterWorld } from "./_roster-world.ts";

/*
 * `seatd list` prints the seats as a tree under the git repository each one works in and then its work, or as --by
 * groups them, reading each folder's git files itself. A daemon played by hand serves rows whose folders are real
 * temporary repositories, so the tree can be read exactly. A real isolated daemon with real seats is in
 * cli-roster-real-daemon.e2e.test.ts.
 */

const TEST_MS = 60_000;
const SETUP_MS = 90_000;
const USAGE_EXIT = 2;
const SIGTERM = 15;

setDefaultTimeout(TEST_MS);

let made: RosterWorld | undefined;
let served: Awaited<ReturnType<typeof standInDaemon>> | undefined;

function world(): RosterWorld {
  if (made === undefined) {
    throw new Error("the world was not made");
  }
  return made;
}

function daemon(): NonNullable<typeof served> {
  if (served === undefined) {
    throw new Error("the stand-in did not start");
  }
  return served;
}

/** The rows the stand-in lists: a seat of each kind of folder, a resource group or two, and an older daemon's row. */
function rosterRows(w: RosterWorld): readonly JsonObject[] {
  return [
    w.row("ant", { workDir: w.widgets, activity: "working", episodeLabel: "ep-ant", group: "pool-a" }),
    w.row("ape", { workDir: w.widgets }),
    w.row("sub", { workDir: w.core }),
    w.row("wt", { workDir: w.worktree, activity: "waiting" }),
    w.row("lab", { workDir: w.widgets, work: "rel.label-x" }),
    w.row("bob", { workDir: w.gadgets, activity: "waiting", group: "pool-a" }),
    w.row("amy", { workDir: w.gadgets, exited: true, exitCode: 3, activity: "dead" }),
    w.row("pat", { workDir: w.plain, group: "pool-b" }),
    w.row("dee", { workDir: w.detached }),
    w.row("eel", { workDir: w.loose }),
    w.row("sig", { workDir: w.loose, exited: true, signal: SIGTERM, activity: "dead" }),
    { seat: "old", pid: 41_012, exited: false },
  ];
}

/** What `seatd list` with these arguments prints, which must succeed with nothing on standard error. */
async function listed(...args: string[]): Promise<string> {
  const run = await daemon().run(["list", ...args]);
  if (run.code !== 0 || run.err !== "") {
    throw new Error(`seatd list ${args.join(" ")} exited ${run.code}: ${run.err}`);
  }
  return run.out;
}

/** The default tree of `rosterRows`, a line each, its detached head at `commit`. */
function rosterTree(commit: string): readonly string[] {
  return [
    "12 seats: 1 working, 6 idle, 2 waiting, 2 exited",
    "├─ acme/detached  1 seat · 0 working",
    `│  └─ ${commit}  1 seat · 0 working`,
    "│     └─ ○ dee  idle     running    pid 41009",
    "├─ acme/gadgets  2 seats · 0 working",
    "│  └─ develop  2 seats · 0 working",
    "│     ├─ ◐ bob  waiting  running    pid 41006",
    "│     └─ ✗ amy  dead     exited 3   pid 41007",
    "├─ acme/widgets  5 seats · 1 working",
    "│  ├─ feature/roster-tree  1 seat · 0 working",
    "│  │  └─ ◐ wt   waiting  running    pid 41004",
    "│  ├─ main  3 seats · 1 working",
    "│  │  ├─ ● ant  working  running    pid 41001  ep-ant",
    "│  │  ├─ ○ ape  idle     running    pid 41002",
    "│  │  └─ ○ sub  idle     running    pid 41003",
    "│  └─ rel.label-x  1 seat · 0 working",
    "│     └─ ○ lab  idle     running    pid 41005",
    "├─ no repo  2 seats · 0 working",
    "│  └─ none  2 seats · 0 working",
    "│     ├─ ○ eel  idle     running    pid 41010          ~/scratch/loose",
    "│     └─ ✗ sig  dead     signal 15  pid 41011          ~/scratch/loose",
    "├─ unknown  1 seat · 0 working",
    "│  └─ unknown  1 seat · 0 working",
    "│     └─ ? old  unknown  running    pid 41012",
    "└─ ~/repos/plain  1 seat · 0 working",
    "   └─ main  1 seat · 0 working",
    "      └─ ○ pat  idle     running    pid 41008",
    "",
  ];
}

/** The flat table of `rosterRows`, trailing spaces left out: by name, the exited seats last. */
function rosterTable(commit: string): readonly string[] {
  return [
    "SEAT  REPO           WORK                 ACTIVITY   STATE      PID    EPISODE",
    "ant   acme/widgets   main                 ● working  running    41001  ep-ant",
    "ape   acme/widgets   main                 ○ idle     running    41002  -",
    "bob   acme/gadgets   develop              ◐ waiting  running    41006  -",
    `dee   acme/detached  ${commit}              ○ idle     running    41009  -`,
    "eel   no repo        none                 ○ idle     running    41010  -",
    "lab   acme/widgets   rel.label-x          ○ idle     running    41005  -",
    "old   unknown        unknown              ? unknown  running    41012  -",
    "pat   ~/repos/plain  main                 ○ idle     running    41008  -",
    "sub   acme/widgets   main                 ○ idle     running    41003  -",
    "wt    acme/widgets   feature/roster-tree  ◐ waiting  running    41004  -",
    "amy   acme/gadgets   develop              ✗ dead     exited 3   41007  -",
    "sig   no repo        none                 ✗ dead     signal 15  41011  -",
    "",
  ];
}

beforeAll(async () => {
  made = await rosterWorld();
  served = await standInDaemon({
    capabilities: [],
    listResult: { seats: [...rosterRows(made)] },
    home: made.home,
  });
}, SETUP_MS);

afterAll(async () => {
  await served?.close();
  await made?.close();
});

describe("the tree, grouped by repository and then by work", () => {
  test("each seat is under its repository and its work, each heading counting its seats and the working", async () => {
    expect((await listed()).split("\n")).toEqual([...rosterTree(world().detachedCommit)]);
  });

  test("a terminal gets the same tree as a pipe, and the pipe no escape code", async () => {
    const piped = await listed();
    expect(hasEscape(piped)).toBe(false);
    const termed = await daemon().pty(["list"], { cols: 200 });
    expect(termed.code).toBe(0);
    expect(stripEscapes(termed.out)).toBe(piped);
  });

  test("a folder that cannot be read is under unknown, and the list still answers", async () => {
    const w = world();
    const locked = await standInDaemon({
      capabilities: [],
      listResult: { seats: [w.row("shut", { workDir: w.gadgets }), w.row("open", { workDir: w.widgets })] },
      home: w.home,
    });
    await w.lock(w.gadgets, true);
    try {
      const run = await locked.run(["list"]);
      expect(run.code).toBe(0);
      expect(pathsOf(run.out)).toEqual({ shut: ["unknown", "unknown"], open: ["acme/widgets", "main"] });
    } finally {
      await w.lock(w.gadgets, false);
      await locked.close();
    }
  });

  test("no git process is started to read the folders", async () => {
    const bin = `${world().dir}/git-bin`;
    const record = `${world().dir}/git-was-run`;
    await Bun.write(`${bin}/git`, `#!/bin/sh\necho "$*" >> '${record}'\nexit 1\n`);
    await Bun.spawn(["chmod", "755", `${bin}/git`]).exited;
    const run = await daemon().run(["list"], {
      env: envOf(`PATH=${bin}:${Bun.env.PATH ?? "/usr/bin:/bin"}`),
    });
    expect(run.code).toBe(0);
    expect(pathsOf(run.out).wt).toEqual(["acme/widgets", "feature/roster-tree"]);
    expect(await Bun.file(record).exists()).toBe(false);
  });
});

describe("--by", () => {
  test("repo,work is the default, and each other grouping nests what it names, outermost first", async () => {
    expect(await listed("--by", "repo,work")).toBe(await listed());
    const byWorkRepo = pathsOf(await listed("--by", "work,repo"));
    expect([byWorkRepo.ant, byWorkRepo.pat, byWorkRepo.wt]).toEqual([
      ["main", "acme/widgets"],
      ["main", "~/repos/plain"],
      ["feature/roster-tree", "acme/widgets"],
    ]);
    const byGroupRepo = pathsOf(await listed("--by", "group,repo"));
    expect([byGroupRepo.ant, byGroupRepo.bob, byGroupRepo.ape]).toEqual([
      ["pool-a", "acme/widgets"],
      ["pool-a", "acme/gadgets"],
      ["no group", "acme/widgets"],
    ]);
    expect(pathsOf(await listed("--by", "repo,group")).pat).toEqual(["~/repos/plain", "pool-b"]);
    expect(pathsOf(await listed("--by", "repo")).sub).toEqual(["acme/widgets"]);
    expect(pathsOf(await listed("--by", "work")).eel).toEqual(["none"]);
    const byGroup = pathsOf(await listed("--by", "group"));
    expect([byGroup.bob, byGroup.pat, byGroup.old]).toEqual([["pool-a"], ["pool-b"], ["no group"]]);
  });

  test("none prints one flat table with every seat's repository, work, activity, state, pid and episode", async () => {
    const lines = (await listed("--by", "none")).split("\n").map((line) => line.trimEnd());
    expect(lines).toEqual([...rosterTable(world().detachedCommit)]);
  });

  test("a grouping it does not know is a bad invocation, and help list names every grouping", async () => {
    const refused = await daemon().run(["list", "--by", "repo,folder"]);
    expect(refused.code).toBe(USAGE_EXIT);
    expect(refused.err).toContain("--by takes repo, work or group, two of them joined by a comma, or none");
    const help = await daemon().run(["help", "list"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("list [--by <grouping>]");
    for (const word of ["repo", "work", "group", "none"]) {
      expect(help.out).toContain(word);
    }
  });
});

test("--json prints the daemon's reply unchanged, every field it sent included", async () => {
  const reply = {
    seats: [
      { seat: "x", pid: 45_001, exited: false, workDir: "/", activity: "pondering", later: { kept: [1, 2] } },
      { seat: "y", pid: 45_002, exited: true, exitCode: 2, activity: "dead" },
    ],
    laterTop: "kept",
  };
  const newer = await standInDaemon({ capabilities: [], listResult: reply });
  try {
    const run = await newer.run(["list", "--json"]);
    expect(run.code).toBe(0);
    expect(run.out).toBe(`${JSON.stringify({ ok: true, command: "list", result: reply })}\n`);
  } finally {
    await newer.close();
  }
});

test("with --remote the folders are read on the remote host, under its home", async () => {
  const w = world();
  const local = `${w.dir}/local`;
  // SSH's stand-in runs its one command with the remote host's home, as a login there would.
  await Bun.write(
    `${local}/bin/ssh`,
    `#!/bin/sh\nfor last; do :; done\nexec env -i HOME='${w.home}' PATH='${local}/remote-bin:/usr/bin:/bin' /bin/sh -c "$last"\n`,
  );
  await Bun.write(
    `${local}/remote-bin/seatd`,
    `#!/bin/sh\nSEATD_ROOT='${daemon().root}' LANG=C.UTF-8 exec '${process.execPath}' '${SEATD_ENTRY}' "$@"\n`,
  );
  await Bun.spawn(["chmod", "755", `${local}/bin/ssh`, `${local}/remote-bin/seatd`]).exited;
  const run = await daemon().run(["--remote", "builder@remote.invalid", "list"], {
    env: envOf(`HOME=${local}/home`, `SEATD_ROOT=${local}/no-daemon`, `PATH=${local}/bin:/usr/bin:/bin`),
  });
  expect(run.code).toBe(0);
  expect(run.out).toBe(await listed());
});
