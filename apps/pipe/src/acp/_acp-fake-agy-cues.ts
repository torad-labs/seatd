import { endCall, makeCall, startJob } from "./_acp-fake-agy-jobs.ts";
import { type JsonObject, numberOf, objectOf, textOf } from "./_acp-fake-agy-json.ts";
import { callMcp } from "./_acp-fake-agy-mcp.ts";
import { startSubagent, subagentsOf, takeSubagentStep } from "./_acp-fake-agy-subagents.ts";
import { endTurn, flushFull, next, say, takeWord, write } from "./_acp-fake-agy-turns.ts";
import { exitSoon, giveUp, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * What each cue of a test (`FakeAgyCue`) does in the stand-in `agy` (`_acp-fake-agy.adapter.ts`).
 */

function stateOf(world: World): JsonObject {
  return {
    conversation: world.conversation,
    args: [...world.args],
    messages: world.messages.map((message) => ({ ...message, told: [...message.told] })),
    jobs: world.jobs.map((job) => ({ ...job, exit: job.exit ?? null })),
    mcpServers: Object.fromEntries([...world.mcp].map(([name, server]) => [name, server.tools])),
    subagents: subagentsOf(world),
  };
}

/** A cue for what the model or a task of it does. The model speaks or calls once the hooks before it are answered. */
async function runModelCue(world: World, cue: JsonObject): Promise<JsonObject | undefined> {
  const kind = textOf(cue, "cue");
  const text = textOf(cue, "text") ?? "";
  const step = numberOf(cue, "step");
  if (kind === "write") {
    await world.turn;
    write(world, text);
    return {};
  }
  if (kind === "say") {
    await world.turn;
    say(world, text, { shouldHoldFull: cue.shouldHoldFull === true });
    return {};
  }
  if (kind === "flushFull") {
    flushFull(world);
    return {};
  }
  if (kind === "endTurn") {
    // Not waited for: a hook may hold it for as long as the session likes.
    next(world, () => endTurn(world));
    return {};
  }
  if (kind === "call") {
    await world.turn;
    const call = {
      id: textOf(cue, "callId") ?? "",
      name: textOf(cue, "name") ?? "",
      args: objectOf(cue, "args") ?? {},
    };
    return await makeCall(world, { ...call, ...(step !== undefined && { step }) });
  }
  if (kind === "result" && step !== undefined) {
    endCall(world, {
      step,
      status: textOf(cue, "status") ?? "DONE",
      text,
      exitCode: numberOf(cue, "exitCode"),
    });
    return {};
  }
  if (kind === "word") {
    await takeWord(world, { sender: textOf(cue, "sender") ?? "", text });
    return {};
  }
  return undefined;
}

async function runSubagentCue(world: World, cue: JsonObject): Promise<JsonObject | undefined> {
  const kind = textOf(cue, "cue");
  const conversation = textOf(cue, "conversation") ?? "";
  const step = numberOf(cue, "step");
  if (kind === "subagent" && step !== undefined) {
    const prompt = textOf(cue, "prompt") ?? "";
    await startSubagent(world, { step, conversation, prompt, isBusy: cue.isBusy === true });
    return {};
  }
  if (kind === "subagentStep" || kind === "subagentKilled") {
    const subagent = world.subagents.get(conversation);
    if (subagent === undefined) {
      return { error: `no subagent runs in ${conversation}` };
    }
    if (kind === "subagentKilled") {
      subagent.timesEnded += 1;
    } else {
      await takeSubagentStep(world, subagent);
    }
    return {};
  }
  return undefined;
}

async function runGiveUpCue(world: World, cue: JsonObject): Promise<JsonObject> {
  await world.turn;
  const isKeptRunning = cue.isKeptRunning === true;
  if (isKeptRunning) {
    for (const message of world.messages) {
      message.isOpen = false;
    }
    world.isWorking = false;
    world.awaited.clear();
    world.reply = undefined;
  }
  giveUp(textOf(cue, "message") ?? "", { canRetry: cue.canRetry === true, isKeptRunning });
  return {};
}

/** One cue from the test (`FakeAgyCue`), read field by field as it arrived, and its answer. */
async function runCue(world: World, cue: JsonObject): Promise<JsonObject> {
  const kind = textOf(cue, "cue");
  if (kind === "state") {
    return stateOf(world);
  }
  if (kind === "launch") {
    const callId = textOf(cue, "callId") ?? "";
    return startJob(world, { callId, isUnmarked: cue.isUnmarked === true, shell: textOf(cue, "shell") });
  }
  if (kind === "mcp") {
    return await callMcp(world, {
      server: textOf(cue, "server") ?? "",
      method: textOf(cue, "method") ?? "",
      params: objectOf(cue, "params") ?? {},
      id: textOf(cue, "id"),
    });
  }
  if (kind === "giveUp") {
    return await runGiveUpCue(world, cue);
  }
  if (kind === "exit") {
    exitSoon(numberOf(cue, "code") ?? 0);
    return {};
  }
  return (
    (await runModelCue(world, cue)) ??
    (await runSubagentCue(world, cue)) ?? { error: `not a cue: ${kind ?? ""}` }
  );
}

export { runCue };
