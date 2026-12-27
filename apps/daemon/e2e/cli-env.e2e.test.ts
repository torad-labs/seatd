import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { bootWithWorkDir, declareArgs, jsonOf, LONG_TEST_TIMEOUT_MS, seatd } from "./_cli.ts";
import { createFleetWorld } from "./_fleet.ts";
import { lastSpecOf, scriptOf } from "./_harness.ts";

const REFUSED = 4;
const world = createFleetWorld();
afterEach(world.runAll);
const CHOSEN = [
  "--env",
  "HOME=/chosen",
  "--env",
  "CLAUDE_CONFIG_DIR=/chosen/claude",
  "--env",
  "CODEX_HOME=/chosen/codex",
  "--env",
  "KEEP=stored",
];
const CALLER = [
  ["HOME", "/caller"],
  ["CLAUDE_CONFIG_DIR", "/caller/claude"],
  ["CODEX_HOME", "/caller/codex"],
] as const;

test(
  "create-only declarations stay hidden and an explicit start keeps stored settings over caller exports",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, {
      storage: "sqlite-file",
      scriptFor: scriptOf(["ok\r\n"]),
    });
    const original = declareArgs("builder", {
      workDir,
      extra: ["--if-absent", ...CHOSEN, "--", "--original"],
    });
    expect((await seatd(daemon, original)).exitCode).toBe(0);
    const listed = await seatd(daemon, ["list", "--json"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).not.toContain("builder");
    const refused = await seatd(
      daemon,
      declareArgs("builder", {
        workDir,
        extra: ["--if-absent", "--json", "--env", "HOME=/replacement", "--", "--replacement"],
      }),
    );
    expect(refused.exitCode).toBe(REFUSED);
    expect(jsonOf(refused)).toMatchObject({
      ok: false,
      command: "declare",
      error: "DECLARATION_EXISTS",
    });
    const started = await seatd(daemon, ["start", "builder", "--env", "BOARD=sample"], { env: CALLER });
    expect(started.exitCode).toBe(0);
    const launched = lastSpecOf(daemon.recording, "builder");
    expect(launched.env.HOME).toBe("/chosen");
    expect(launched.env.CLAUDE_CONFIG_DIR).toBe("/chosen/claude");
    expect(launched.env.CODEX_HOME).toBe("/chosen/codex");
    expect(launched.env.KEEP).toBe("stored");
    expect(launched.env.BOARD).toBe("sample");
    expect(launched.args).toContain("--original");
    expect(launched.args).not.toContain("--replacement");
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "caller exports replace stored heads at declare or start without changing a sibling's daemon defaults",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
    const declared = declareArgs("redeclared", { workDir, extra: CHOSEN });
    const direct = declareArgs("direct", { workDir, extra: CHOSEN });
    expect((await seatd(daemon, declared)).exitCode).toBe(0);
    expect((await seatd(daemon, direct)).exitCode).toBe(0);

    const updated = await seatd(daemon, declareArgs("redeclared", { workDir, extra: [] }), { env: CALLER });
    expect(updated.exitCode).toBe(0);
    const directCaller = [...CALLER, ["HOME", "/direct"]] as const;
    expect((await seatd(daemon, ["start", "direct"], { env: directCaller })).exitCode).toBe(0);
    const started = await seatd(daemon, ["start", "redeclared", "--env", "KEEP=stored"]);
    expect(started.exitCode).toBe(0);
    const expected = Object.fromEntries([...CALLER, ["KEEP", "stored"]]);
    expect(lastSpecOf(daemon.recording, "direct").env).toMatchObject(
      Object.fromEntries([...CALLER, ["KEEP", "stored"], ["HOME", "/direct"]]),
    );
    expect(lastSpecOf(daemon.recording, "redeclared").env).toMatchObject(expected);

    // Neither update may turn the caller's exports into defaults for another declaration.
    expect(
      (await seatd(daemon, declareArgs("env-head", { workDir, extra: ["--env", "ONLY=sample"] }))).exitCode,
    ).toBe(0);
    expect((await seatd(daemon, ["start", "env-head", "--env", "ONLY=sample"])).exitCode).toBe(0);
    const environment = lastSpecOf(daemon.recording, "env-head").env;
    expect(environment.HOME).toBe(daemon.root.config.seatEnv.HOME);
    expect(environment.CLAUDE_CONFIG_DIR).toBe(daemon.root.config.seatEnv.CLAUDE_CONFIG_DIR);
    expect(environment.CODEX_HOME).toBe(daemon.root.config.seatEnv.CODEX_HOME);
    expect(environment.ONLY).toBe("sample");
  },
  LONG_TEST_TIMEOUT_MS,
);
