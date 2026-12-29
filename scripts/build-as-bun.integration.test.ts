import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd, setUp } from "./_temp-tree.ts";

/**
 * A compiled seatd program started under Bun's names (scripts/compiled-as-bun.ts). The build is the real
 * `scripts/build.ts` into a folder under /tmp, and the program is reached the ways a script's `node` is: by a link of
 * that name, by its path or found on a PATH. Bun makes such a link itself, to whichever Bun needed a `node` first,
 * and a compiled program can be that Bun: here `seatd-workflows`, acting as Bun, makes the link to itself.
 */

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
const SYSTEM_PATH = "/usr/bin:/bin";
/** What a script's interpreter is started with. Environment names are the shell's, so they are entries. */
const env = Object.fromEntries([
  ["HOME", root],
  ["PATH", SYSTEM_PATH],
]);
const run: { readonly cwd: string; readonly env: Readonly<Record<string, string>> } = { cwd: root, env };

beforeAll(async () => {
  await setUp(["bun", BUILD_SCRIPT, "--out", out], { cwd: "/" });
  await setUp(["mkdir", "-p", links, firstMade], { cwd: "/" });
  for (const name of ["node", "bun", "nodejs"]) {
    await setUp(["ln", "-s", `${out}/seatd`, `${links}/${name}`], { cwd: "/" });
  }
  // The other program makes the link as Bun does: acting as Bun, to itself, under the name `node`.
  await setUp(
    [
      `${out}/seatd-workflows`,
      "-e",
      `require("node:fs").symlinkSync(process.execPath, ${JSON.stringify(`${firstMade}/node`)})`,
    ],
    {
      cwd: root,
      env: Object.fromEntries([...Object.entries(env), ["BUN_BE_BUN", "1"]]),
    },
  );
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await Bun.spawn(["rm", "-rf", root]).exited;
});

test("started as node or as bun it is Bun: it runs the script, with its arguments, and ends as the script does", async () => {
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

test("found on a PATH through a link another program made to one of its other names, it is Bun too", async () => {
  const path = Object.fromEntries([
    ["HOME", root],
    ["PATH", `${firstMade}:${SYSTEM_PATH}`],
  ]);
  const found = await runToEnd(["sh", "-c", "node -e 'console.log(1 + 2)'"], { cwd: root, env: path });

  expect(found).toEqual({ stdout: "3\n", stderr: "", exit: 0 });
});

test("under any other name it is the program it was built as, and runs no script", async () => {
  const ran = await runToEnd([`${links}/nodejs`, "-e", "console.log(6 * 7)"], run);

  expect(ran.stdout).not.toContain("42");
  expect(ran.exit).not.toBe(0);
});

test("it is the script's own process: a signal sent to it reaches the script, and it ends as the script ends", async () => {
  const script = [
    `process.on("SIGTERM", () => { console.log("told to end"); process.exit(${ENDED_AS_TOLD}); });`,
    'console.log("ready " + process.pid);',
    "setInterval(() => undefined, 1000);",
  ].join("\n");
  const child = Bun.spawn([`${links}/node`, "-e", script], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  // Whatever happens below, nothing of it outlives the test.
  await using _ended = {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
  const said = child.stdout.getReader();
  const decoder = new TextDecoder();
  let heard = "";
  /** Reads what it says next; false once it has said everything. */
  const hear = async (): Promise<boolean> => {
    const { value, done } = await said.read();
    heard += decoder.decode(value, { stream: true });
    return !done;
  };
  // Until the script has its handler, the signal would end it as a signal ends any program.
  let isSaying = true;
  while (isSaying && !heard.includes("\n")) {
    isSaying = await hear();
  }
  child.kill("SIGTERM");
  while (isSaying) {
    isSaying = await hear();
  }

  expect(heard).toBe(`ready ${child.pid}\ntold to end\n`);
  expect(await child.exited).toBe(ENDED_AS_TOLD);
});
