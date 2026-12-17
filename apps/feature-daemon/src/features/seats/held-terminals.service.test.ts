import { describe, expect, test } from "bun:test";
import {
  connected,
  createWorld,
  decoder,
  encoder,
  exitOf,
  settle,
  spawned,
  specFor,
  terminalOf,
} from "./_held-terminals-world.ts";
import { readSeatTag } from "./seat-tag.policy.ts";

/*
 * The seat processes the terminal holder keeps, over the memory holder (20-terminal-holder.md section 6):
 * a spawn waits for the holder's answer, bytes pass both ways, and the holder's own stop, a second
 * controller and a detach each leave this daemon's seats as the design says.
 */

describe("seats in the terminal holder", () => {
  test("a spawn starts the process on a held terminal, tagged with its seat, and bytes pass both ways", async () => {
    const world = await connected();
    const { process, read } = await spawned(world, "eli-1");
    const terminal = terminalOf(world, process.pid);

    expect(terminal.spawn.argv).toEqual(["/usr/bin/claude", "--resume", "abc"]);
    expect(terminal.spawn.env).toMatchObject(
      Object.fromEntries([
        ["TERM", "screen"],
        ["COLORTERM", "truecolor"],
        ["HOME", "/home/tester"],
      ]),
    );
    const tag = readSeatTag(terminal.spawn.tag);
    expect(tag.ok && tag.value.token).toBe("token-of-eli-1");

    terminal.emit(encoder.encode("hello"));
    process.write(encoder.encode("typed"), "caller");
    expect(read).toEqual(["hello"]);
    expect(terminal.written.map((bytes) => decoder.decode(bytes))).toEqual(["typed"]);
  });

  test("what a new terminal reads before its spawn is answered reaches its seat, in order", async () => {
    const world = await connected();
    const pending = world.holding.launcher.spawn(specFor("eli-1"));
    const [terminal] = world.holder.terminals;
    terminal?.emit(encoder.encode("early "));
    terminal?.emit(encoder.encode("bytes"));
    const started = await pending;
    if (!started.ok) {
      throw new Error(started.error.reason);
    }
    const read: string[] = [];
    started.value.onData((chunk: Uint8Array) => read.push(decoder.decode(chunk)));
    expect(read).toEqual(["early ", "bytes"]);
  });

  test("a seat that lets its process go releases the terminal, which hangs the process up", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    process[Symbol.dispose]();
    expect(world.holder.terminals).toEqual([]);
  });
});

describe("the terminal a held seat is told it has", () => {
  test("a held terminal is never named dumb: a caller's dumb TERM is left behind", async () => {
    const world = await connected();
    const spec = specFor("eli-1");
    const env = Object.fromEntries([...Object.entries(spec.env), ["TERM", "dumb"]]);
    const started = await world.holding.launcher.spawn({ ...spec, env });
    if (!started.ok) {
      throw new Error(started.error.reason);
    }
    const terminal = terminalOf(world, started.value.pid);

    expect(terminal.spawn.env.TERM).toBe("xterm-256color");
    expect(terminal.spawn.terminalName).toBe("xterm-256color");
  });
});

describe("a spawn the terminal holder does not start", () => {
  test("the daemon names its holder's build: the one its welcome named, null from an older holder, none unreached", async () => {
    const build = {
      kind: "built",
      version: "0.1.1",
      commit: "74dc550",
      dirty: false,
      bun: "1.4.5",
      id: "h",
    } as const;
    expect((await connected({ build })).holding.holderBuild).toEqual(build);
    expect((await connected()).holding.holderBuild).toBeNull();
    expect(createWorld({ build }).holding.holderBuild).toBeUndefined();
  });

  test("a spawn before the holder is reached fails launchFailed, and nothing starts", async () => {
    const world = createWorld();
    expect(await world.holding.launcher.spawn(specFor("eli-1"))).toEqual({
      ok: false,
      error: { kind: "launchFailed", reason: "the terminal holder is unreachable" },
    });
    expect(world.holder.terminals).toEqual([]);
  });

  test("a spawn the holder refuses fails launchFailed with the holder's reason", async () => {
    const world = await connected();
    world.holder.failNextSpawn("no such file");
    expect(await world.holding.launcher.spawn(specFor("eli-1"))).toEqual({
      ok: false,
      error: { kind: "launchFailed", reason: "no such file" },
    });
  });
});

describe("the holder's own stop, a second controller and a detach", () => {
  test("a holder that stops tells the seats first, then every exit follows", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    world.holder.stop();
    await settle();
    expect(world.heard.stops).toHaveLength(1);
    expect(seen.exit).toBeDefined();
  });

  test("a controller that takes the holder over leaves this daemon driving nothing", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    await world.holder.connect({
      output: () => undefined,
      exited: () => undefined,
      stopping: () => undefined,
      disconnected: () => undefined,
    });
    await settle();
    process.write(encoder.encode("ignored"), "caller");
    expect(terminalOf(world, process.pid).written).toEqual([]);
    expect(world.logger.errors()).toContain(
      "another feature daemon took the terminal holder; this one no longer drives its seats",
    );
    expect(world.holder.connections).toBe(2);
  });

  test("a detach leaves every terminal held for the next daemon, and refuses new spawns", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    world.holding.detach();
    process[Symbol.dispose]();
    expect(world.holder.isControlled).toBe(false);
    expect(world.holder.terminals.map((terminal) => terminal.pid)).toEqual([process.pid]);
    const refused = await world.holding.launcher.spawn(specFor("eli-2"));
    expect(refused.ok).toBe(false);
  });
});
