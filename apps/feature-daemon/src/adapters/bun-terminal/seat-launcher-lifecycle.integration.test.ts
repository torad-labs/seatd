import { describe, expect, test } from "@seatd/host/_seated-tests";
import { EXACT_STOP_OBSERVE_MS } from "@seatd/host/exact-stop";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { collect, LOOP_FOREVER, reap, scriptSpec, start } from "./_seat-launcher-fixtures.ts";

const KILLING = [
  { signal: "SIGKILL" },
  { signal: "SIGHUP" },
  { signal: "SIGTERM" },
  { signal: "SIGINT" },
] as const;

describe("bun terminal launcher: resize and signals", () => {
  test("a resize changes the terminal's size and tells the process", async () => {
    using seatProcess = await start(
      scriptSpec(`trap 'echo winch-$(stty size)' WINCH; echo ready; ${LOOP_FOREVER}`),
    );
    const output = collect(seatProcess);

    await output.waitFor("ready");
    seatProcess.resize({ cols: 120, rows: 40 });

    await output.waitFor("winch-40 120");

    expect(output.text()).toContain("winch-40 120");

    await reap(seatProcess);
  });

  test("a signal the process handles is delivered, and the process lives on", async () => {
    using seatProcess = await start(
      scriptSpec(`trap 'echo got-usr1' USR1; trap 'echo got-term; exit 4' TERM; echo ready; ${LOOP_FOREVER}`),
    );
    const output = collect(seatProcess);

    await output.waitFor("ready");
    seatProcess.signal("SIGUSR1");
    await output.waitFor("got-usr1");
    seatProcess.signal("SIGTERM");

    expect(await seatProcess.exited).toEqual({ code: 4, signal: undefined });
  });
});

describe("bun terminal launcher: how a process ends", () => {
  test("an exact Stop whose observation deadline passes answers unconfirmed", async () => {
    using child = await start(scriptSpec("exec sleep 30"));
    const clock = createManualClock();
    const answer = child.stopExact?.(clock);
    clock.advance(EXACT_STOP_OBSERVE_MS);
    expect(await answer).toBe(false);
    expect(await child.exited).toEqual({ code: undefined, signal: "SIGKILL" });
  });

  for (const row of KILLING) {
    test(`a process killed by ${row.signal} exits with that signal and no code`, async () => {
      // Whether the signal lands before or after the shell becomes sleep, the default action ends it.
      using seatProcess = await start(scriptSpec("echo ready; exec sleep 30"));
      const output = collect(seatProcess);
      await output.waitFor("ready");

      seatProcess.signal(row.signal);

      expect(await seatProcess.exited).toEqual({ code: undefined, signal: row.signal });
    });
  }

  test("a process that exits on its own reports its code", async () => {
    using seatProcess = await start(scriptSpec("exit 7"));

    expect(await seatProcess.exited).toEqual({ code: 7, signal: undefined });
  });

  test("the pid is the process's own", async () => {
    using seatProcess = await start(scriptSpec('echo "pid=$$"'));
    const output = collect(seatProcess);

    await seatProcess.exited;

    expect(output.text()).toBe(`pid=${seatProcess.pid}\r\n`);
  });
});

describe("bun terminal launcher: disposal", () => {
  test("disposing a process twice is harmless", async () => {
    using seatProcess = await start(scriptSpec("exit 0"));
    await seatProcess.exited;

    seatProcess[Symbol.dispose]();

    expect(() => seatProcess[Symbol.dispose]()).not.toThrow();
  });

  test("disposing the processes of exited seats releases every terminal", async () => {
    // Counting terminal descriptors needs a process of its own, since tests here run concurrently. A terminal's
    // descriptors are character devices, on Linux and macOS alike, and so is nothing the launches leave behind
    // otherwise, so the count of character devices returns to what it was before the first launch.
    const adapterPath = Bun.fileURLToPath(new URL("./seat-launcher.adapter.ts", import.meta.url));
    const script = `
      import { fstatSync, readdirSync } from "node:fs";
      import { createBunTerminalAdapter } from ${JSON.stringify(adapterPath)};
      const devices = () => readdirSync("/dev/fd").filter((fd) => {
        try { return fstatSync(Number(fd)).isCharacterDevice(); } catch { return false; }
      }).length;
      const before = devices();
      const terminalsOpen = () => devices() - before;
      const launcher = createBunTerminalAdapter();
      const seats = [];
      for (let seat = 0; seat < 20; seat += 1) {
        const result = await launcher.spawn({
          executable: "/bin/sh", args: ["-c", "echo x"], cwd: "/", env: { PATH: "/usr/bin:/bin" },
          size: { cols: 80, rows: 24 }, scope: undefined,
        });
        if (!result.ok) throw new Error(result.error.reason);
        result.value.onData(() => {});
        seats.push(result.value);
      }
      await Promise.all(seats.map((seat) => seat.exited));
      for (const seat of seats) seat[Symbol.dispose]();
      let open = terminalsOpen();
      for (let attempt = 0; attempt < 50 && open !== 0; attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        open = terminalsOpen();
      }
      console.log(JSON.stringify({ open }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ open: 0 });
  });
});
