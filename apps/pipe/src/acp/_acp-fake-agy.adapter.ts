import { fixtureBrainOf, fixtureStoreNoteOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { runCue } from "./_acp-fake-agy-cues.ts";
import { killJobs } from "./_acp-fake-agy-jobs.ts";
import {
  asObject,
  isObject,
  type Json,
  listOf,
  numberOf,
  objectOf,
  parsed,
  textOf,
} from "./_acp-fake-agy-json.ts";
import { openTranscript, takeMessage, transcriptsOf } from "./_acp-fake-agy-turns.ts";
import { complain, type FakeAgyPlan, note, print, shell, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * A stand-in for Google's `agy` on its own pipe (`agy --print= --input-format stream-json …`), run as a real program
 * that a test names with `--agy-bin` or puts on a PATH (`_acp-fake-agy-control.adapter.ts`). It is the provider edge of
 * the tests and nothing of seatd's: it and its parts (`_acp-fake-agy-*.ts`) import no project code but the tests' own,
 * for where `agy` keeps its state and how a group is signalled. It takes the person's messages on stdin and tells its
 * steps on stdout, runs the hooks and connects the MCP servers of the folders it is given with `--add-dir`, starts real
 * commands, and writes its transcript in the test's own HOME. The shapes are those `agy` 1.6.2 was recorded writing.
 *
 * What the model does is the test's to say, over a loopback control port the program announces in its control folder:
 * one JSON cue a request, one JSON answer. Tests that need no more of it than an answer lay a plan beside it instead.
 */

/** The program a test's `agy` runs, by its own path, for the launcher script that names it. */
const FAKE_AGY_PROGRAM: string = import.meta.path;
/** The variable naming the control folder, set by the launcher script alone. */
const CONTROL_VARIABLE = "FAKE_AGY_CONTROL";
/** The file in the control folder that says how often more the password store does not answer. */
const STALLS = "stalls";
const INTERRUPTED = 1;
const REFUSED = 2;
/** What it says without an account (agy 1.6.4). */
const LISTS_NO_MODELS =
  "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.";
const OPENS_NO_PIPE = "authentication failed or timed out";
/** How often it looks whether the test's folder is still there: it ends with it. */
const LOOK_MS = 200;
const ROSTER = ["gemini-4-neon", "gemini-4-argon"].flatMap((model) =>
  ["Low", "Medium", "High"].map((effort) => `${model}-${effort.toLowerCase()}\t${model} (${effort})`),
);

async function serveCues(world: World): Promise<void> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A call waits for its hooks, which may wait on a person.
    idleTimeout: 0,
    fetch: async (request: Request): Promise<Response> => {
      const cue: unknown = await request.json();
      if (!isObject(cue)) {
        return Response.json({ error: "not a cue" });
      }
      try {
        return Response.json(await runCue(world, cue));
      } catch (error: unknown) {
        return Response.json({ error: String(error) });
      }
    },
  });
  const announcement = `${world.control}/agy-${Date.now()}-${process.pid}.json`;
  await Bun.write(
    `${announcement}.part`,
    JSON.stringify({ pid: process.pid, ppid: process.ppid, port: server.port }),
  );
  shell('mv "$1" "$2"', [`${announcement}.part`, announcement]);
}

function valuesOf(args: readonly string[], flag: string): readonly string[] {
  return args.flatMap((word, index) => {
    const value = args[index + 1];
    if (word !== flag || value === undefined) {
      return [];
    }
    return [value];
  });
}

/** Ends as `agy` does when it opens no conversation: with its reason as the result of a turn that never was. */
function refuse(reason: string): never {
  print({ event: "result", result: { status: "ERROR", error: reason } });
  complain(reason);
  process.exit(REFUSED);
}

/** The next step of a conversation taken up again. */
async function stepsIn(transcript: string): Promise<number> {
  const file = Bun.file(transcript);
  if (!(await file.exists())) {
    return 0;
  }
  const steps = (await file.text())
    .split("\n")
    .map((line) => numberOf(parsed(line) ?? {}, "step_index") ?? -1);
  return Math.max(-1, ...steps) + 1;
}

/** The run's state. The transcript goes under HOME, so the program runs only where HOME is the test's own. */
async function worldOf(control: string): Promise<World> {
  const args = Bun.argv.slice(2);
  const home = Bun.env.HOME ?? "";
  if (!`${home}/`.startsWith(control.slice(0, control.lastIndexOf("/") + 1))) {
    throw new Error("fake agy runs only in a test's own HOME");
  }
  const plan: FakeAgyPlan = await Bun.file(`${control}/plan.json`).json();
  const [conversation = plan.conversation ?? crypto.randomUUID()] = valuesOf(args, "--conversation");
  return {
    control,
    cwd: process.cwd(),
    brain: fixtureBrainOf(home),
    args,
    addDirs: valuesOf(args, "--add-dir"),
    plan,
    conversation,
    steps: new Map(),
    messages: [],
    running: new Set(),
    awaited: new Set(),
    untold: [],
    heldFull: [],
    reply: undefined,
    jobs: [],
    announced: new Map(),
    mcp: new Map(),
    subagents: new Map(),
    turn: Promise.resolve(),
    isWorking: false,
    isAsleep: false,
    nextMcpId: 0,
  };
}

async function openConversation(world: World): Promise<void> {
  const { args, conversation, plan } = world;
  if (plan.refusal !== undefined) {
    refuse(plan.refusal);
  }
  const [transcript = ""] = transcriptsOf(world, conversation);
  if (args.includes("--conversation") && !(await Bun.file(transcript).exists())) {
    refuse(`conversation "${conversation}" not found`);
  }
  world.steps.set(conversation, await stepsIn(transcript));
  openTranscript(world, conversation);
  note(world, { event: "opened", conversation });
  const init: Record<string, Json> = { cwd: world.cwd, permissionMode: "always-proceed" };
  const [model] = valuesOf(args, "--model");
  if (model !== undefined) {
    init.model = model;
  }
  print({ event: "init", conversationId: conversation, init });
}

function takeSignals(world: World): void {
  process.on("SIGINT", () => {
    killJobs(world);
    const result = { status: "ERROR", error: "interrupted", finishedReason: "interrupted" };
    print({ event: "result", result });
    process.exit(INTERRUPTED);
  });
  process.on("SIGTERM", () => {
    if (world.plan.isDeaf !== true) {
      process.exit(0);
    }
  });
}

function messageOf(line: string): string {
  return listOf(objectOf(parsed(line), "message"), "content")
    .map((block) => textOf(asObject(block), "text") ?? "")
    .join("");
}

/**
 * Whether it finds no account, as `agy` 1.6.4 looks for one: a store that did not answer is noted in a file, and while
 * that file is there no `agy` asks the store. The wait of 5 s for the store is left out.
 */
async function findsNoAccount(control: string): Promise<boolean> {
  const storeNote = Bun.file(fixtureStoreNoteOf(Bun.env.HOME ?? ""));
  if (await storeNote.exists()) {
    return true;
  }
  const stalls = Bun.file(`${control}/${STALLS}`);
  if (await stalls.exists()) {
    const left = Number(await stalls.text());
    if (left > 0) {
      await stalls.write(String(left - 1));
      await storeNote.write(new Date().toISOString());
      return true;
    }
  }
  const plan: FakeAgyPlan = await Bun.file(`${control}/plan.json`).json();
  return plan.isSignedOut === true;
}

async function runFakeAgy(control: string): Promise<void> {
  const world = await worldOf(control);
  takeSignals(world);
  setInterval(() => {
    Bun.file(`${control}/plan.json`)
      .exists()
      .then(
        (isThere) => isThere || process.exit(0),
        (error: unknown): void => complain(`could not look for its folder: ${String(error)}`),
      );
  }, LOOK_MS);
  note(world, { event: "started", args: [...world.args], env: { ...Bun.env } });
  await serveCues(world);
  if (world.plan.isMute !== true) {
    await openConversation(world);
  }
  const decoder = new TextDecoder();
  let unread = "";
  for await (const chunk of Bun.stdin.stream()) {
    unread += decoder.decode(chunk, { stream: true });
    let newline = unread.indexOf("\n");
    while (newline >= 0) {
      await takeMessage(world, messageOf(unread.slice(0, newline)));
      unread = unread.slice(newline + 1);
      newline = unread.indexOf("\n");
    }
  }
  note(world, { event: "input ended" });
  if (world.plan.isDeaf !== true) {
    process.exit(0);
  }
}

if (Bun.main === import.meta.path) {
  const control = Bun.env[CONTROL_VARIABLE] ?? "";
  const isListing = Bun.argv[2] === "models";
  if (await findsNoAccount(control)) {
    note({ control }, { event: "found no account", isListing });
    if (isListing) {
      complain(LISTS_NO_MODELS);
      process.exit(1);
    }
    refuse(OPENS_NO_PIPE);
  }
  if (isListing) {
    note({ control }, { event: "listed models", env: { ...Bun.env } });
    process.stdout.write(`${ROSTER.join("\n")}\n`);
  } else {
    await runFakeAgy(control);
  }
}

export { CONTROL_VARIABLE, FAKE_AGY_PROGRAM, STALLS };
