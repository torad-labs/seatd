import { expect, test } from "bun:test";
import { closeSync, constants, existsSync, openSync, readdirSync } from "node:fs";
import { PROGRAM_ENV_VARIABLE } from "@seatd/host/scope-variables";
import { ENTRY, env, framesOf, until } from "./_managed-launch.ts";
import { inFolder, journalsIn, launch } from "./_seatless-launch.ts";

/* `seatd-pipe --no-seat`, as whoever starts a program for itself runs it: no daemon, and the program as it would be. */

const PROGRAM_EXIT = 7;
const KILLED = 137;
const NOT_FOUND = 127;
const USAGE = 2;
const LINGER_SECONDS = 2.5;
const LAST_EXIT = 37;
const STOPPED = 143;
const RACES = 8;
/** Past the moment in which a launcher still passes on a stop its whole group was sent. */
const HEARD_MS = 200;
const PID = /^\d+$/u;
const ENV_NAMES = "console.log(JSON.stringify(Object.keys(process.env).sort()))";
const INPUT_KIND = "console.log(require('node:fs').fstatSync(0).isCharacterDevice())";

function isAlive(pid: number): boolean {
  return Bun.spawnSync(["kill", "-0", String(pid)], { stderr: "ignore" }).exitCode === 0;
}

async function pidIn(path: string): Promise<number> {
  await until(() => {
    if (existsSync(path)) {
      return true;
    }
  });
  let text = "";
  while (!PID.test(text)) {
    text = (await Bun.file(path).text()).trim();
  }
  return Number(text);
}

async function gone(pid: number): Promise<void> {
  await until(() => {
    if (!isAlive(pid)) {
      return true;
    }
  });
}

test("the program runs in its folder and keeps its streams and exit code, and its journal is all it leaves", async () => {
  await inFolder(async (root) => {
    const child = launch(["/bin/sh", "-c", `pwd; cat; echo broken >&2; exit ${PROGRAM_EXIT}`], { root });
    child.stdin.write("typed\n");
    child.stdin.end();
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ stdout, stderr, exit }).toEqual({
      stdout: `${root}\ntyped\n`,
      stderr: "broken\n",
      exit: PROGRAM_EXIT,
    });
    const [journal = ""] = journalsIn(root);
    const kinds = framesOf(`${root}/pipes/${journal}`).map((frame) => frame.kind);
    expect(kinds).toContain("output");
    expect(readdirSync(`${root}/pipes/${journal}`).filter((name) => name.endsWith(".sock"))).toEqual([]);
  });
});

test("the program is given exactly the environment written down for it, or else the launcher's own", async () => {
  await inFolder(async (root) => {
    const given = launch([process.execPath, "-e", ENV_NAMES], {
      root,
      env: { own: "launcher", [PROGRAM_ENV_VARIABLE]: JSON.stringify({ only: "program" }) },
    });
    const names: readonly string[] = JSON.parse(await new Response(given.stdout).text());
    expect(names).toContain("only");
    expect(names).not.toContain("own");
    const shared = launch(["/usr/bin/env"], { root, env: { own: "launcher" } });
    const lines = (await new Response(shared.stdout).text()).trim().split("\n");
    expect(lines.toSorted()).toEqual(["PATH=/bin:/usr/bin", "own=launcher"]);
    const broken = launch(["/usr/bin/env"], { root, env: { [PROGRAM_ENV_VARIABLE]: "[1]" } });
    expect(await new Response(broken.stdout).text()).toBe("");
    expect(await broken.exited).toBe(USAGE);
  });
});

test("a program given no input reads none and is not told that some is coming", async () => {
  await inFolder(async (root) => {
    const without = launch([process.execPath, "-e", INPUT_KIND], { root, flags: ["--no-input"] });
    expect(await new Response(without.stdout).text()).toBe("true\n");
    const counted = launch(["/usr/bin/wc", "-c"], { root, flags: ["--no-input"] });
    expect((await new Response(counted.stdout).text()).trim()).toBe("0");
  });
});

test("the channel is the program's alone: its far end hears the program close it while the launcher runs on", async () => {
  await inFolder(async (root) => {
    const path = `${root}/channel`;
    Bun.spawnSync(["mkfifo", path]);
    const held = openSync(path, constants.O_RDWR);
    const reader = Bun.spawn(["/bin/cat", path], { stdout: "pipe" });
    const script = "echo through >&3; exec 3>&-; read word; echo $word";
    const child = launch(["/bin/sh", "-c", script], { root, flags: ["--channel"], channel: held });
    closeSync(held);
    expect(await new Response(reader.stdout).text()).toBe("through\n");
    expect(child.exitCode).toBeNull();
    child.stdin.write("after\n");
    child.stdin.end();
    expect(await new Response(child.stdout).text()).toBe("after\n");
    expect(await child.exited).toBe(0);
  });
});

test("what a program leaves running is still heard to its end", async () => {
  await inFolder(async (root) => {
    const child = launch(["/bin/sh", "-c", `(sleep ${LINGER_SECONDS}; echo late) & echo early`], { root });
    expect(await new Response(child.stdout).text()).toBe("early\nlate\n");
    expect(await child.exited).toBe(0);
  });
});

test("a launch that ends with its starter leaves nothing once the program ends, and once it is told to stop", async () => {
  await inFolder(async (root) => {
    const flags = ["--end-with", String(process.pid)];
    const left = `${root}/left.pid`;
    const ended = launch(["/bin/sh", "-c", `sleep 600 & echo $! > ${left}`], {
      root,
      flags,
      isGroupLeader: true,
    });
    expect(await ended.exited).toBe(0);
    expect(isAlive(await pidIn(left))).toBe(false);

    const running = `${root}/running.pid`;
    const stopped = launch(["/bin/sh", "-c", `trap '' TERM; echo $$ > ${running}; sleep 600 & wait`], {
      root,
      flags,
      isGroupLeader: true,
    });
    const pid = await pidIn(running);
    // Told twice, as a caller that gives up does: the second finds nothing more to do.
    stopped.kill("SIGTERM");
    stopped.kill("SIGTERM");
    expect(await stopped.exited).toBe(KILLED);
    expect(isAlive(pid)).toBe(false);
  });
});

test("a program on a terminal, which leads a group of its own, ends with its launch too", async () => {
  await inFolder(async (root) => {
    const running = `${root}/running.pid`;
    const flags = ["--tty", "--end-with", String(process.pid)];
    const script = `trap '' TERM HUP; echo $$ > ${running}; sleep 600 & wait`;
    const stopped = launch(["/bin/sh", "-c", script], { root, flags, isGroupLeader: true });
    const pid = await pidIn(running);
    stopped.kill("SIGTERM");
    expect(await stopped.exited).toBe(KILLED);
    expect(isAlive(pid)).toBe(false);
  });
});

test("a stop reaches the program once, sent to the launcher alone or to a whole group", async () => {
  await inFolder(async (root) => {
    const script = `trap 'echo stop; over=1' TERM; echo ready; while [ -z "$over" ]; do sleep 0.1; done; sleep 0.5`;
    for (const [flags, targetOf] of [
      [[], (pid: number): string => String(pid)],
      [["--group-stops"], (pid: number): string => `-${pid}`],
    ] as const) {
      const child = launch(["/bin/sh", "-c", script], { root, flags, isGroupLeader: true });
      const reader = child.stdout.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe("ready\n");
      await Bun.sleep(HEARD_MS);
      Bun.spawnSync(["kill", "-TERM", "--", targetOf(child.pid)]);
      let heard = "";
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        heard += new TextDecoder().decode(part.value);
      }
      expect(heard, flags.join(" ")).toBe("stop\n");
      expect(await child.exited).toBe(0);
    }
  });
});

test("a stop of the whole group costs neither the program's exit nor what it left running still says", async () => {
  await inFolder(async (root) => {
    const left = "trap '' TERM; (sleep 1; echo last) &";
    const script = `${left} trap 'exit ${LAST_EXIT}' TERM; echo ready; while :; do sleep 0.1; done`;
    // The launcher may see the program end before it hears of the stop itself, so several are stopped.
    const ends = Array.from({ length: RACES }, async () => {
      const child = launch(["/bin/sh", "-c", script], {
        root,
        flags: ["--group-stops"],
        isGroupLeader: true,
      });
      const reader = child.stdout.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      process.kill(-child.pid, "SIGTERM");
      const last = new TextDecoder().decode((await reader.read()).value);
      return `${first}${last}${await child.exited}`;
    });
    expect(new Set(await Promise.all(ends))).toEqual(new Set([`ready\nlast\n${LAST_EXIT}`]));
  });
});

test("a launcher whose program ended on its group's stop ends on the next, though something still holds the output", async () => {
  await inFolder(async (root) => {
    const script = `trap '' TERM; sleep 600 & trap 'exit ${LAST_EXIT}' TERM; echo ready; while :; do sleep 0.1; done`;
    const child = launch(["/bin/sh", "-c", script], { root, flags: ["--group-stops"], isGroupLeader: true });
    try {
      await child.stdout.getReader().read();
      const exit = await until(() => {
        process.kill(-child.pid, "SIGTERM");
        return child.exitCode ?? undefined;
      });
      expect(exit).toBe(STOPPED);
    } finally {
      process.kill(-child.pid, "SIGKILL");
    }
  });
});

test("a launch ends with a starter that was killed", async () => {
  await inFolder(async (root) => {
    const pids = `${root}/program.pid`;
    const command = [
      ...[process.execPath, "--no-install", ENTRY, "--no-seat", "--journals", `${root}/pipes`, "--no-input"],
      ...["--end-with", "STARTER", "--", "/bin/sh", "-c", `echo $$ > ${pids}; exec sleep 600`],
    ];
    const script = [
      `const command = ${JSON.stringify(command)}.map((word) => word.replace(/^STARTER$/u, String(process.pid)));`,
      "Bun.spawn(command, { stdio: ['ignore', 'ignore', 'ignore'], detached: true });",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const starter = Bun.spawn([process.execPath, "-e", script], {
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const pid = await pidIn(pids);
    starter.kill("SIGKILL");
    await gone(pid);
    expect(isAlive(pid)).toBe(false);
  });
});

test("a launcher in its starter's own group refuses to end it, and a program that is not there is said", async () => {
  await inFolder(async (root) => {
    const shared = launch(["/bin/echo", "ran"], { root, flags: ["--end-with", String(process.pid)] });
    expect(await new Response(shared.stdout).text()).toBe("");
    expect(await shared.exited).toBe(USAGE);
    const missing = launch(["no-such-program"], { root });
    expect(await new Response(missing.stderr).text()).toContain("no-such-program");
    expect(await missing.exited).toBe(NOT_FOUND);
  });
});

test("a launch that names a seat, a daemon or a place it cannot have starts nothing, and a seated one is as strict", async () => {
  await inFolder(async (root) => {
    const ran = `${root}/ran`;
    const program = ["--", "/usr/bin/touch", ran];
    const refused = [
      ["--no-seat", "--name", "desk"],
      ["--no-seat", "--root", root],
      ["--no-seat", "--stream-v2", `${root}/stream`],
      ["--no-seat", "--cwd", "relative"],
      ["--no-seat", "--journals", "relative"],
      ["--no-seat", "--tty", "--no-input"],
      ["--no-seat", "--tty", "--channel"],
      ["--no-seat", "--tty", "--group-stops"],
      ["--cwd", root],
      ["--channel"],
    ].map(async (flags) => {
      const child = Bun.spawn([process.execPath, "--no-install", ENTRY, ...flags, ...program], {
        cwd: root,
        env,
        stdio: ["ignore", "ignore", "ignore"],
      });
      return await child.exited;
    });
    expect(new Set(await Promise.all(refused))).toEqual(new Set([USAGE]));
    expect(existsSync(ran)).toBe(false);
  });
});
