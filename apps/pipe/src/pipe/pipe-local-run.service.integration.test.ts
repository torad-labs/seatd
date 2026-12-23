import { expect, test } from "bun:test";
import manifest from "../../package.json" with { type: "json" };
import { selfCommandOf } from "../adapters/host-files/pipe-self.adapter.ts";
import { type FakeProcess, type Host, hostDeps } from "./_pipe-host.ts";
import { CALLER_ENV, inScene, PROGRAM, PROGRAM_ARGS, until, WRAPPER } from "./_pipe-scene.ts";
import { switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import { PEER_SOCKET_ON } from "./pipe-translator-args.policy.ts";

const HARNESS_MAP: string = new URL(
  "../../../../fixtures/splice-harness-map/desktop-harnesses.v1.json",
  import.meta.url,
).pathname;
const GEMINI = "claude-antigravity--gem-4-neon";
const CODEX = "claude-oai--6.2-sol";
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const HOST_SESSION_VARIABLE = "CLAUDE_CODE_HOST_SESSION_ID";
const REQUEST_ID = "request_id";
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const SETTINGS = ["--extra-settings", "/project/one.json", "--extra-settings", "/project/with spaces.json"];

function initialize(host: Host): void {
  host.send('{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}\n');
}

function setModel(host: Host, model: string): void {
  const request = { type: "control_request", [REQUEST_ID]: model, request: { subtype: "set_model", model } };
  host.send(`${JSON.stringify(request)}\n`);
}

async function startedAt(host: Host, count: number): Promise<FakeProcess> {
  await until(() => host.started.length === count, `process ${count} launched`);
  const child = host.started.at(-1);
  if (child === undefined) {
    throw new Error("no process launched");
  }
  return child;
}

test("switches Claude to Gemini via an explicit map while keeping GPT on Claude Code with no daemon", async () => {
  const { host, deps, lines } = hostDeps(CALLER_ENV);
  wireHost(host);
  const running = runPipe(["--harness-map", HARNESS_MAP, "--", PROGRAM, ...PROGRAM_ARGS], deps);
  const first = await startedAt(host, 1);
  expect(first.argv).toEqual([PROGRAM, ...PROGRAM_ARGS]);
  expect(first.read).toEqual([]);
  const session = "afbb76ae-b40b-48de-ac74-eb661273889c";
  host.setSessionId(first.pid, session);
  initialize(host);
  setModel(host, GEMINI);
  const gemini = await startedAt(host, SECOND_LAUNCH);
  const sourceTranslator = ["/test/bin/bun", "/test/seatd-pipe.ts", "--agy"];
  expect(gemini.argv.slice(0, sourceTranslator.length)).toEqual(sourceTranslator);
  expect(gemini.argv).toContain(`--model=${GEMINI}`);
  setModel(host, CODEX);
  const gptOnClaude = await startedAt(host, THIRD_LAUNCH);
  expect(gptOnClaude.argv.slice(0, 1 + PROGRAM_ARGS.length)).toEqual([PROGRAM, ...PROGRAM_ARGS]);
  expect(gptOnClaude.argv).not.toContain("--codex");
  expect(gptOnClaude.argv).toContain(`--model=${CODEX}`);
  expect(gptOnClaude.argv).toContain(`--resume=${session}`);
  expect(lines).toContain(
    `seatd-pipe: harness map ${HARNESS_MAP}: family 'openai' runs on 'codex', which pipeHarnessMap.harnesses has no translator for, so it has no switch`,
  );
  host.close();
  gptOnClaude.end({ code: 0, signal: undefined });
  expect(await running).toBe(0);
});

test.each(["session", "off"])(
  "starts directly on the bundled translator with AGY reads %s and both settings paths",
  async (mode) => {
    const { host, deps } = hostDeps(CALLER_ENV);
    const running = runPipe(
      [
        "--harness-map",
        HARNESS_MAP,
        ...SETTINGS,
        `--agy-reads=${mode}`,
        "--",
        PROGRAM,
        ...PROGRAM_ARGS,
        `--model=${GEMINI}`,
      ],
      { ...deps, self: () => selfCommandOf({ execPath: "/renamed/seatd-pipe", linuxLauncherPid: 4100 }) },
    );
    const child = await startedAt(host, 1);
    expect(child.argv).toEqual([
      "/proc/4100/exe",
      "--agy",
      "--extra-settings=/project/one.json",
      "--extra-settings=/project/with spaces.json",
      `--agy-reads=${mode}`,
      `--stands-in-for=${PROGRAM}`,
      ...PROGRAM_ARGS,
      `--model=${GEMINI}`,
    ]);
    host.close();
    child.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  },
);

test("a missing harness map is logged once and the built-in translator still receives stdin", async () => {
  const missingMap = `/tmp/seatd-harness-map-${crypto.randomUUID()}.json`;
  const { host, deps, lines } = hostDeps(CALLER_ENV);
  const running = runPipe(
    ["--harness-map", missingMap, "--", PROGRAM, ...PROGRAM_ARGS, `--model=${GEMINI}`],
    deps,
  );
  const child = await startedAt(host, 1);
  expect(child.argv).toContain("--agy");
  expect(child.argv).toContain(`--model=${GEMINI}`);

  const input = '{"type":"user","message":"keep the caller’s first turn"}\n';
  host.send(input);
  host.close();
  await until(() => child.read?.join("") === input, "translator receives stdin");
  child.end({ code: 0, signal: undefined });
  expect(await running).toBe(0);
  expect(lines.filter((line) => line.includes(missingMap))).toEqual([
    `seatd-pipe: harness map ${missingMap} is missing; using built-in switches`,
  ]);
});

test("an old daemon gets neither a seat nor swap reports, even as Desktop switches models", async () => {
  const env = { ...CALLER_ENV, [HOST_SESSION_VARIABLE]: DESKTOP_SESSION };
  await inScene(
    { hasSwapReports: false, pipeSpawn: switchPlan(PROGRAM, PROGRAM_ARGS) },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      const running = runPipe(
        ["--root", daemon.root, "--name", "desk", "--", PROGRAM, ...PROGRAM_ARGS],
        deps,
      );
      const first = await startedAt(host, 1);
      expect(first.argv).toEqual([PROGRAM, ...PROGRAM_ARGS]);
      initialize(host);
      setModel(host, GEMINI);
      const translator = await startedAt(host, SECOND_LAUNCH);
      expect(translator.argv).toContain("--agy");
      host.close();
      translator.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(daemon.sent("pipeSpawn")).toEqual([]);
      expect(daemon.reports()).toEqual([]);
    },
    env,
  );
});

test("a capable daemon keeps its own plan, with launcher flags prepended before stand-in arguments and swap reports intact", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PROGRAM_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const running = runPipe(
      [
        "--root",
        daemon.root,
        "--name",
        "desk",
        ...SETTINGS,
        "--agy-reads",
        "off",
        "--",
        PROGRAM,
        ...PROGRAM_ARGS,
      ],
      deps,
    );
    expect((await startedAt(host, 1)).argv).toEqual([...WRAPPER, PROGRAM, ...PROGRAM_ARGS]);
    initialize(host);
    setModel(host, GEMINI);
    const translator = await startedAt(host, SECOND_LAUNCH);
    const translatorStart = [
      ...WRAPPER,
      TRANSLATOR,
      "--agy",
      "--extra-settings=/project/one.json",
      "--extra-settings=/project/with spaces.json",
      "--agy-reads=off",
      // This daemon advertises `pipe-peer-socket`, so its bridge may name the peer socket in its session record.
      PEER_SOCKET_ON,
      `--stands-in-for=${PROGRAM}`,
    ];
    expect(translator.argv.slice(0, translatorStart.length)).toEqual(translatorStart);
    await until(() => daemon.reports().some((event) => event.kind === "replaced"), "replacement reported");
    host.close();
    translator.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
    expect(daemon.reports().map((event) => event.kind)).toEqual([
      "started",
      "replacing",
      "replaced",
      "exited",
    ]);
  });
});

test.each(["--version", "-V"])(
  "%s prints the package version, then the build, on stdout with no program",
  async (flag) => {
    const { host, deps, lines } = hostDeps(CALLER_ENV);
    const written: string[] = [];
    const code = await runPipe([flag], {
      ...deps,
      resolve: () => undefined,
      writeStdout: (bytes: Uint8Array): void => {
        written.push(new TextDecoder().decode(bytes));
      },
    });
    expect(code).toBe(0);
    // Run from source, the build is the Bun this runs on and no more.
    expect(written.join("")).toBe(`${manifest.version}\nfrom source (Bun ${Bun.version})\n`);
    expect(lines).toEqual([]);
    expect(host.started).toEqual([]);
  },
);
