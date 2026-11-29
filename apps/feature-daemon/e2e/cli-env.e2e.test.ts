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
  "create-only CLI declarations preserve an unstarted durable template hidden from the live list",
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
    expect((await seatd(daemon, ["start", "builder", "--env", "BOARD=sample"])).exitCode).toBe(0);
    const launched = lastSpecOf(daemon.recording, "builder");
    expect(launched.env.HOME).toBe("/chosen");
    expect(launched.env.CLAUDE_CONFIG_DIR).toBe("/chosen/claude");
    expect(launched.env.CODEX_HOME).toBe("/chosen/codex");
    expect(launched.args).toContain("--original");
    expect(launched.args).not.toContain("--replacement");
  },
  LONG_TEST_TIMEOUT_MS,
);

for (const later of ["declare", "start"]) {
  test(
    `a later ${later} without --env can replace stored head settings with its caller exports`,
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
      const declared = await seatd(daemon, declareArgs("env-head", { workDir, extra: CHOSEN }));
      expect(declared.exitCode).toBe(0);
      let args = ["start", "env-head"];
      if (later === "declare") {
        args = declareArgs("env-head", { workDir, extra: [] });
      }
      const updated = await seatd(daemon, args, { env: CALLER });
      expect(updated.exitCode).toBe(0);
      let started = updated;
      if (later === "declare") {
        started = await seatd(daemon, ["start", "env-head", "--env", "KEEP=stored"]);
      }
      expect(started.exitCode).toBe(0);
      expect(lastSpecOf(daemon.recording, "env-head").env).toMatchObject(
        Object.fromEntries([...CALLER, ["KEEP", "stored"]]),
      );
    },
    LONG_TEST_TIMEOUT_MS,
  );
}

test(
  "a later explicit start keeps the other stored head settings instead of its caller exports",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
    expect((await seatd(daemon, declareArgs("env-head", { workDir, extra: CHOSEN }))).exitCode).toBe(0);
    expect(
      (await seatd(daemon, ["start", "env-head", "--env", "BOARD=sample"], { env: CALLER })).exitCode,
    ).toBe(0);
    expect(lastSpecOf(daemon.recording, "env-head").env).toMatchObject(
      Object.fromEntries([
        ["HOME", "/chosen"],
        ["CLAUDE_CONFIG_DIR", "/chosen/claude"],
        ["CODEX_HOME", "/chosen/codex"],
        ["KEEP", "stored"],
        ["BOARD", "sample"],
      ]),
    );
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "an explicit declaration still inherits configured daemon defaults for omitted names",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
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
