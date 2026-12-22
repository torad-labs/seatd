import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { testsOn } from "@seatd/host/_platform-tests";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { SEAT, SEAT_TOKEN } from "../../pipe/_pipe-scene.ts";
import { standIn } from "../../pipe/_pipe-stand-in.ts";
import { groupCpusCommand } from "./group-cpus.adapter.ts";

const GROUP = "checks";
/** The launcher as its caller starts it. */
const PIPE = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const TASKSET = "/usr/bin/taskset";
/** A CPU no host here has. */
const ABSENT_CPU = "8191";
const FIRST_NUMBER = /\d+/u;

interface Asked {
  readonly command: readonly string[] | undefined;
  readonly lines: readonly string[];
}

/** What the group's command is with `config` as the client's file, or with no file, and the lines said of it. */
async function askWith(
  config: string | undefined,
  host: { readonly taskset: string | undefined } = { taskset: TASKSET },
): Promise<Asked> {
  const folder = mkdtempSync("/tmp/pipe-group-cpus-");
  try {
    if (config !== undefined) {
      await Bun.write(`${folder}/seatd/client.json`, config);
    }
    const lines: string[] = [];
    const command = await groupCpusCommand({
      env: Object.fromEntries([["XDG_CONFIG_HOME", folder]]),
      group: GROUP,
      taskset: host.taskset,
      err: (line: string): void => {
        lines.push(line);
      },
    });
    return { command, lines };
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

function namingCpus(cpus: string): string {
  return JSON.stringify({ groupCpus: Object.fromEntries([[GROUP, cpus]]) });
}

/** The CPUs a program is held to, as the kernel lists them for `/proc/self/status`, with `command` before it or not. */
function heldTo(command: readonly string[]): string {
  const ran = Bun.spawnSync([
    ...command,
    "/bin/sed",
    "-n",
    "s/^Cpus_allowed_list:\\t//p",
    "/proc/self/status",
  ]);
  return ran.stdout.toString().trim();
}

/** The CPUs a program is held to when the launcher itself starts it, in a seat of the group, with `config`. */
async function launchedHeldTo(config: string): Promise<string> {
  const program = ["/bin/sed", "-n", "s/^Cpus_allowed_list:\\t//p", "/proc/self/status"];
  // `env` stands for the wrapper that makes a capped seat's scope, which these tests need no user manager for.
  const plan = { seat: SEAT, token: SEAT_TOKEN, argv: ["/usr/bin/env", "--", ...program], env: {} };
  const pipeSpawn: JsonValue = { ok: true, result: plan };
  const daemon = await standIn({ pipeSpawn });
  try {
    await Bun.write(`${daemon.root}/config/seatd/client.json`, config);
    const seated = ["--root", daemon.root, "--name", SEAT, "--group", GROUP, "--"];
    const launcher = Bun.spawn([process.execPath, PIPE, ...seated, ...program], {
      env: Object.fromEntries([
        ["PATH", Bun.env.PATH],
        ["HOME", daemon.root],
        ["XDG_CONFIG_HOME", `${daemon.root}/config`],
      ]),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    return (await new Response(launcher.stdout).text()).trim();
  } finally {
    daemon.end();
  }
}

/** One CPU this test may run on. */
function ownCpu(): string {
  return FIRST_NUMBER.exec(heldTo([]))?.[0] ?? "";
}

testsOn("linux", () => {
  describe("a group's CPUs", () => {
    test("hold the program its command becomes, and what the program starts", async () => {
      const cpu = ownCpu();
      const { command, lines } = await askWith(namingCpus(cpu));
      expect(lines).toEqual([]);
      expect(heldTo(command ?? [])).toBe(cpu);
      expect(heldTo([...(command ?? []), "/bin/sh", "-c", '"$@"', "sh"])).toBe(cpu);
    });

    test("hold a program the launcher starts", async () => {
      const cpu = ownCpu();
      expect(await launchedHeldTo(namingCpus(cpu))).toBe(cpu);
      expect(await launchedHeldTo("{}")).toBe(heldTo([]));
    });

    test.each([
      { what: "CPUs the host does not have", config: namingCpus(ABSENT_CPU), says: "taskset" },
      { what: "a list that is none", config: namingCpus("four"), says: "groupCpus.checks must be" },
      { what: "a file that is not JSON", config: "{", says: "client.json" },
    ])("are left alone, and one line says why, for $what", async ({ config, says }) => {
      const { command, lines } = await askWith(config);
      expect(command).toBeUndefined();
      expect(lines).toEqual([expect.stringContaining(says)]);
    });
  });
});

describe("a group's CPUs", () => {
  test.each([
    { what: "there is no file", config: undefined },
    { what: "the file names none", config: '{"root":"/srv/seatd"}' },
  ])("are left alone with nothing said when $what", async ({ config }) => {
    expect(await askWith(config)).toEqual({ command: undefined, lines: [] });
  });

  test("are left alone, and one line says why, when taskset cannot be run at all", async () => {
    // A taskset that went since it was found: the spawn itself fails, and the seat is already admitted.
    const { command, lines } = await askWith(namingCpus("0"), { taskset: "/nonexistent/taskset" });
    expect(command).toBeUndefined();
    expect(lines).toEqual([expect.stringContaining("/nonexistent/taskset could not be run")]);
  });

  test("are left alone, and one line says so, on a host without taskset", async () => {
    const { command, lines } = await askWith(namingCpus("0"), { taskset: undefined });
    expect(command).toBeUndefined();
    expect(lines).toEqual([expect.stringContaining("no taskset")]);
  });
});
