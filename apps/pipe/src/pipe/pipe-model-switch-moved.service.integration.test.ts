import { expect, test } from "bun:test";
import { asDesktop } from "./_pipe-desktop.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { controlRequestLine } from "./_pipe-launch-conformance-helpers.ts";
import { inScene, PROGRAM, SCOPE, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, OLD_INIT, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * What Desktop changed of a session's folders and MCP servers comes with it to the program a model switch starts: the
 * next program is started in the folder the session was moved to, is given each folder added, and has off each MCP
 * server the person turned off, all as the program before took them.
 */

const LAUNCHED_IN = "/home/user/project";
const MOVED_TO = "/home/user/other";
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const FAILED_EXIT = 4;

type Desktop = ReturnType<typeof asDesktop>;

interface Exchange {
  readonly request: Record<string, unknown>;
  readonly answer?: Record<string, unknown>;
}

interface Scene {
  readonly host: Host;
  readonly desktop: Desktop;
  /** Desktop asks, and the running program answers. */
  asked(id: string, exchange: Exchange): Promise<void>;
  /** The program a switch to the translator starts, once it was given the switch itself. */
  switched(): Promise<FakeProcess>;
}

function answerLine(id: string, body: Record<string, unknown>): string {
  const response = Object.fromEntries([
    ["subtype", "success"],
    ["request_id", id],
    ["response", body],
  ]);
  return JSON.stringify({ type: "control_response", response });
}

function moveAsked(id: string, path: string): string {
  return controlRequestLine(id, { subtype: "set_cwd", path });
}

async function askIn(host: Host, line: string): Promise<void> {
  host.send(`${line}\n`);
  await until(() => host.started.at(-1)?.read?.join("").includes(line) === true, "the program was asked");
}

/** The program the switch started, once it took it. */
async function takenOver(host: Host): Promise<FakeProcess> {
  await until(() => host.started.length > 1, "the next program started");
  const next = host.started.at(-1);
  if (next === undefined) {
    throw new Error("no program was started");
  }
  await acceptSwitch(next, "r1");
  return next;
}

/** Runs `body` with a session on the plain program, then ends the program it is left on. */
async function inSession(
  body: (scene: Scene) => Promise<void>,
  how: { realPlaceOf?(path: string): string | undefined; wire?(host: Host): void } = {},
): Promise<void> {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    how.wire?.(host);
    const desktop = asDesktop(
      { ...deps, realPlaceOf: how.realPlaceOf ?? ((path: string): string => path) },
      { session: DESKTOP_SESSION },
    );
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.started[0]?.say(OLD_INIT);
    await body({
      host,
      desktop,
      asked: async (id: string, { request, answer = {} }: Exchange): Promise<void> => {
        await askIn(host, controlRequestLine(id, request));
        host.started.at(-1)?.say(answerLine(id, answer));
        await until(() => desktop.seen().includes(answerLine(id, answer)), `the answer to ${id}`);
      },
      switched: async (): Promise<FakeProcess> => {
        host.send(`${SET_TRANSLATOR}\n`);
        return await takenOver(host);
      },
    });
    host.started.at(-1)?.end({ code: 0, signal: undefined });
    const code = await running;
    if (code !== 0) {
      throw new Error(`the launcher ended with ${code}`);
    }
  });
}

test("the next program is started where the session was moved to, and is not asked to move", async () => {
  await inSession(async ({ host, asked, switched }) => {
    const move = { subtype: "set_cwd", path: MOVED_TO };
    await asked("ask-trust", { request: move, answer: { status: "needs_trust", directory: MOVED_TO } });
    await asked("move", { request: move, answer: { status: "ok", cwd: MOVED_TO, changed: true } });
    // Moved there again: it stays there. A path that is not found leaves it there too.
    await asked("again", { request: move, answer: { status: "ok", cwd: MOVED_TO, changed: false } });
    await asked("lost", {
      request: { subtype: "set_cwd", path: "/gone" },
      answer: { status: "rejected", reason: "not_found" },
    });
    const next = await switched();
    expect(host.started.map(({ cwd }) => cwd)).toEqual([LAUNCHED_IN, MOVED_TO]);
    expect(next.read?.join("")).not.toContain("set_cwd");
  });
});

test("a session whose move waits for the person's trust stays where it was launched", async () => {
  await inSession(async ({ asked, switched }) => {
    await asked("move", {
      request: { subtype: "set_cwd", path: MOVED_TO },
      answer: { status: "needs_trust", directory: MOVED_TO },
    });
    expect((await switched()).cwd).toBe(LAUNCHED_IN);
  });
});

test("a move the program answers only as it is stopped is where the next one is started", async () => {
  let endFirst: (() => void) | undefined;
  await inSession(
    async ({ host }) => {
      const [first] = host.started;
      await askIn(host, moveAsked("move", MOVED_TO));
      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => first?.signals.includes("SIGTERM") === true, "the first program was asked to end");
      first?.say(answerLine("move", { status: "ok", cwd: MOVED_TO, changed: true }));
      endFirst?.();
      expect((await takenOver(host)).cwd).toBe(MOVED_TO);
    },
    {
      wire: (host: Host): void =>
        host.onSignal((process, signal) => {
          const end = (): void => process.end({ code: undefined, signal });
          if (process === host.started[0]) {
            endFirst = end;
            return;
          }
          end();
        }),
    },
  );
});

test("a program started again because its replacement failed is started where the session was moved to", async () => {
  await inSession(
    async ({ host, asked }) => {
      await asked("move", {
        request: { subtype: "set_cwd", path: MOVED_TO },
        answer: { status: "ok", cwd: MOVED_TO, changed: true },
      });
      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === THIRD_LAUNCH, "went back to the first program");
      expect(host.started.at(-1)?.argv).toContain(PROGRAM);
      expect(host.started.at(-1)?.cwd).toBe(MOVED_TO);
    },
    {
      wire: (host: Host): void =>
        host.onStart((process, index) => {
          if (index === 1) {
            process.end({ code: FAILED_EXIT, signal: undefined });
            return;
          }
          process.moveTo(SCOPE);
        }),
    },
  );
});

test("each MCP server is as the person last switched it, told to the next program after its servers", async () => {
  await inSession(async ({ asked, switched }) => {
    const toggle = (serverName: string, isEnabled: boolean): Exchange => ({
      request: { subtype: "mcp_toggle", serverName, enabled: isEnabled },
    });
    await asked("docs-off", toggle("docs", false));
    await asked("mail-off", toggle("mail", false));
    await asked("mail-on", toggle("mail", true));
    await asked("servers", {
      request: { subtype: "mcp_set_servers", servers: { docs: { command: "docs" } } },
    });
    const given = (await switched()).read?.join("") ?? "";
    const at = (words: string): number => given.indexOf(words);
    expect(given.match(/mcp_toggle/gu)).toHaveLength(SECOND_LAUNCH);
    expect(at('"serverName":"docs","enabled":false')).toBeGreaterThan(at("mcp_set_servers"));
    expect(at('"serverName":"mail","enabled":true')).toBeGreaterThan(at("mcp_set_servers"));
  });
});

test("a folder added to the session is given to the next program once, unless its link was retargeted since", async () => {
  const places = new Map([
    ["/data/notes", "/data/notes"],
    ["/data/link", "/data/notes"],
  ]);
  await inSession(
    async ({ asked, switched }) => {
      const add = (path: string): Exchange => ({
        request: { subtype: "add_directory", ...Object.fromEntries([["mount_path", path]]) },
      });
      await asked("notes", add("/data/notes"));
      await asked("notes-again", add("/data/notes"));
      await asked("link", add("/data/link"));
      await asked("effort", {
        request: { subtype: "apply_flag_settings", settings: { effortLevel: "xhigh" } },
      });
      places.set("/data/link", "/secret");
      const next = await switched();
      const given = next.read?.join("") ?? "";
      expect(next.argv).toContain("--effort=xhigh");
      expect(next.argv).toContain("--add-dir=/data/notes");
      expect(next.argv).not.toContain("--add-dir=/data/link");
      expect(given.match(/add_directory/gu)).toHaveLength(1);
      expect(given).toContain('"mount_path":"/data/notes"');
      expect(given).not.toContain("/data/link");
    },
    { realPlaceOf: (path: string): string | undefined => places.get(path) },
  );
});

test("a worktree entered internally via the process session record becomes the replacement launch folder", async () => {
  const worktree = "/home/user/project/.claude/worktrees/feature";
  await inSession(async ({ host, switched }) => {
    const [first] = host.started;
    if (first === undefined) {
      throw new Error("expected initial process");
    }
    host.setSessionId(first.pid, "s-worktree");
    host.setSessionCwd(first.pid, worktree);
    const next = await switched();
    expect(next.cwd).toBe(worktree);
    expect(next.argv).toContain("--resume=s-worktree");
  });
});
