import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd, setUp } from "./_temp-tree.ts";
import { withFolderFirstOnPath, withVariable } from "./environment.ts";

const TEST_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 120_000;
const SCRIPT_EXIT = 7;
const ENDED_AS_TOLD = 3;

setDefaultTimeout(TEST_TIMEOUT_MS);

const BUILD_SCRIPT = Bun.fileURLToPath(new URL("build.ts", import.meta.url));
const root = `/tmp/seatd-build-as-bun-${crypto.randomUUID()}`;
const out = `${root}/out`;
const links = `${root}/as-bun`;
const firstMade = `${root}/first-made`;
const env = Object.fromEntries([
  ["HOME", root],
  ["PATH", "/usr/bin:/bin"],
]);
const run: Parameters<typeof runToEnd>[1] = { cwd: root, env };

beforeAll(async () => {
  await setUp(["bun", BUILD_SCRIPT, "--out", out, "seatd", "seatd-workflows"], { cwd: "/" });
  await setUp(["mkdir", "-p", links, firstMade], { cwd: "/" });
  for (const name of ["node", "bun", "nodejs"]) {
    await setUp(["ln", "-s", `${out}/seatd`, `${links}/${name}`], { cwd: "/" });
  }
  // Reproduce Bun's shared node link when a compiled applet creates it first.
  await setUp(
    [
      `${out}/seatd-workflows`,
      "-e",
      `require("node:fs").symlinkSync(process.execPath, ${JSON.stringify(`${firstMade}/node`)})`,
    ],
    { cwd: root, env: withVariable(env, ["BUN_BE_BUN", "1"]) },
  );
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await Bun.spawn(["rm", "-rf", root]).exited;
});

test("node runs scripts with their arguments and exit status; bun reports its version", async () => {
  const script = `${root}/arguments.js`;
  await Bun.write(script, "console.log(JSON.stringify(process.argv.slice(2)));\n");

  expect(await runToEnd([`${links}/node`, "-e", "console.log(6 * 7)"], run)).toEqual({
    stdout: "42\n",
    stderr: "",
    exit: 0,
  });
  expect(await runToEnd([`${links}/node`, script, "one", "two words"], run)).toEqual({
    stdout: '["one","two words"]\n',
    stderr: "",
    exit: 0,
  });
  const ended = await runToEnd([`${links}/node`, "-e", `process.exit(${SCRIPT_EXIT})`], run);
  expect(ended.exit).toBe(SCRIPT_EXIT);
  expect(await runToEnd([`${links}/bun`, "--version"], run)).toEqual({
    stdout: `${Bun.version}\n`,
    stderr: "",
    exit: 0,
  });
});

test("node on PATH runs scripts through a link made by seatd-workflows", async () => {
  const found = await runToEnd(["sh", "-c", "node -e 'console.log(1 + 2)'"], {
    cwd: root,
    env: withFolderFirstOnPath(env, firstMade),
  });

  expect(found).toEqual({ stdout: "3\n", stderr: "", exit: 0 });
});

test("a nodejs link still runs seatd, not the script", async () => {
  const ran = await runToEnd([`${links}/nodejs`, "-e", "console.log(6 * 7)"], run);

  expect(ran.stdout).not.toContain("42");
  expect(ran.exit).not.toBe(0);
});

test("node keeps the script's PID and delivers SIGTERM to its handler", async () => {
  const script = [
    `process.on("SIGTERM", () => { console.log("told to end"); process.exit(${ENDED_AS_TOLD}); });`,
    'console.log("ready " + process.pid);',
    "setInterval(() => undefined, 1000);",
  ].join("\n");
  const child = Bun.spawn([`${links}/node`, "-e", script], {
    ...run,
    stdout: "pipe",
    stderr: "pipe",
  });
  await using _ended = {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
  const decoder = new TextDecoder();
  let heard = "";
  let isReady = false;
  for await (const bytes of child.stdout) {
    heard += decoder.decode(bytes, { stream: true });
    if (!isReady && heard.includes("\n")) {
      isReady = true;
      child.kill("SIGTERM");
    }
  }

  expect(heard).toBe(`ready ${child.pid}\ntold to end\n`);
  expect(await child.exited).toBe(ENDED_AS_TOLD);
});
