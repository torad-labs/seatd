import { appendTranscript, ask, endPrompts, takeLine } from "./_acp-fake-agy-acp.ts";
import { announce, startJob } from "./_acp-fake-agy-jobs.ts";
import { isObject, type JsonObject, objectOf, textOf } from "./_acp-fake-agy-json.ts";
import { callMcp } from "./_acp-fake-agy-mcp.ts";
import { runSubagentCue, subagentsOf } from "./_acp-fake-agy-subagents.ts";
import { exitSoon, type HeldPrompt, send, shell, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * A stand-in for Google's `agy acp`, run as a real program named `agy` on a test's PATH
 * (`_acp-product-world.adapter.ts`). It is the provider edge of the product check and nothing of seatd's: it and
 * its parts (`_acp-fake-agy-*.ts`) import no project code. It speaks ACP over its stdio as `agy` does, reads the
 * PreToolUse hooks and the MCP config of the folders it is given with `--add-dir`, runs each hook through a shell
 * before a command, starts the command line the hook answered with, leading its own group, and reaps it. It writes
 * `agy`'s transcript where the test's world says `agy` keeps it. Like `agy`, it has no cancel for a command it
 * started: it never signals one, so a command that ends was ended by the product, by the test's own cleanup, or by
 * itself. A subagent it runs is a conversation it names over ACP; cancelled by that name, the subagent tells its end
 * as the test scripted it: at once, more than once, or only when cued (`_acp-fake-agy-subagents.ts`).
 *
 * A test drives it over a loopback control port it announces in its control folder: one JSON cue a request, one JSON
 * answer. What it was asked over ACP, what it started, how each start ended, which process started it and what each
 * subagent was sent and told are answered to the `state` cue.
 */

/** The program a test's `agy` runs, by its own path, for the world to write into the launcher script. */
const FAKE_AGY_PROGRAM: string = import.meta.path;
/** The variables naming the control folder and `agy`'s conversations folder, set by the launcher script alone. */
const CONTROL_VARIABLE = "FAKE_AGY_CONTROL";
const BRAIN_VARIABLE = "FAKE_AGY_BRAIN";

function stateOf(world: World): JsonObject {
  return {
    pid: process.pid,
    ppid: process.ppid,
    sessionId: world.sessionId ?? null,
    addDirs: [...world.addDirs],
    requests: world.requests,
    prompts: world.prompts.map((prompt) => ({
      sessionId: prompt.sessionId,
      text: prompt.text,
      isNotice: prompt.isNotice,
      isOpen: prompt.isOpen,
    })),
    jobs: world.jobs.map((job) => ({
      callId: job.callId,
      pid: job.pid,
      commandLine: job.commandLine,
      exit: job.exit ?? null,
    })),
    mcpServers: Object.fromEntries([...world.mcp].map(([name, server]) => [name, server.tools])),
    subagents: subagentsOf(world),
  };
}

/** The cues that speak for `agy` in the session: an update, a transcript line, a prompt's end, a question. */
async function runSessionCue(world: World, cue: JsonObject): Promise<JsonObject | undefined> {
  const kind = textOf(cue, "cue");
  if (kind === "emit") {
    const sessionId = textOf(cue, "sessionId") ?? world.sessionId ?? "";
    send({ method: "session/update", params: { sessionId, update: objectOf(cue, "update") ?? {} } });
    return {};
  }
  if (kind === "transcript") {
    appendTranscript(world, { sessionId: textOf(cue, "sessionId"), record: objectOf(cue, "record") ?? {} });
    return {};
  }
  if (kind === "endPrompt") {
    const stopReason = textOf(cue, "stopReason") ?? "end_turn";
    endPrompts(world, { stopReason, wanted: (prompt: HeldPrompt): boolean => !prompt.isNotice });
    return {};
  }
  if (kind === "ask") {
    return await ask(world, { method: textOf(cue, "method") ?? "", params: objectOf(cue, "params") ?? {} });
  }
  return undefined;
}

/** One cue from the test's world (`FakeAgyCue`), read field by field as it arrived, and its answer. */
async function runCue(world: World, cue: JsonObject): Promise<JsonObject> {
  const kind = textOf(cue, "cue");
  if (kind === "state") {
    return stateOf(world);
  }
  if (kind === "hook") {
    return { ...(await announce(world, objectOf(cue, "call") ?? {})) };
  }
  if (kind === "launch") {
    const callId = textOf(cue, "callId") ?? "";
    return startJob(world, { callId, isUnmarked: cue.isUnmarked === true, shell: textOf(cue, "shell") });
  }
  if (kind === "mcp") {
    const server = textOf(cue, "server") ?? "";
    return await callMcp(world, {
      server,
      method: textOf(cue, "method") ?? "",
      params: objectOf(cue, "params") ?? {},
    });
  }
  if (kind === "exit" && typeof cue.code === "number") {
    exitSoon(cue.code);
    return {};
  }
  return (
    runSubagentCue(world, cue) ?? (await runSessionCue(world, cue)) ?? { error: `not a cue: ${kind ?? ""}` }
  );
}

function addDirsOf(argv: readonly string[]): readonly string[] {
  const dirs: string[] = [];
  for (const [index, word] of argv.entries()) {
    const dir = argv[index + 1];
    if (word === "--add-dir" && dir !== undefined) {
      dirs.push(dir);
    }
  }
  return dirs;
}

async function serveCues(world: World): Promise<void> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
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
  await Bun.write(`${announcement}.part`, JSON.stringify({ pid: process.pid, port: server.port }));
  shell('mv "$1" "$2"', [`${announcement}.part`, announcement]);
}

/** The run's state, when the program was started inside a test's world: both folders share the world's root. */
function worldOf(control: string | undefined, brain: string | undefined): World {
  // The transcript is written under `brain`: only a folder inside the test's own tree is ever written to.
  if (
    control === undefined ||
    brain === undefined ||
    !brain.startsWith(control.slice(0, control.lastIndexOf("/")))
  ) {
    throw new Error(
      "fake agy runs only inside a test world: its control and brain folders must share the root",
    );
  }
  return {
    control,
    brain,
    addDirs: addDirsOf(Bun.argv),
    requests: [],
    prompts: [],
    jobs: [],
    announced: new Map(),
    mcp: new Map(),
    asked: new Map(),
    subagents: new Map(),
    sessionId: undefined,
    nextAsk: 0,
    nextMcpId: 0,
  };
}

async function runFakeAgy(): Promise<void> {
  const world = worldOf(Bun.env[CONTROL_VARIABLE], Bun.env[BRAIN_VARIABLE]);
  await serveCues(world);
  const decoder = new TextDecoder();
  let unread = "";
  for await (const chunk of Bun.stdin.stream()) {
    unread += decoder.decode(chunk, { stream: true });
    let end = unread.indexOf("\n");
    while (end >= 0) {
      await takeLine(world, unread.slice(0, end));
      unread = unread.slice(end + 1);
      end = unread.indexOf("\n");
    }
  }
  exitSoon(0);
}

if (Bun.main === import.meta.path) {
  await runFakeAgy();
}

export { BRAIN_VARIABLE, CONTROL_VARIABLE, FAKE_AGY_PROGRAM };
