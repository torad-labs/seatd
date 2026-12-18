import { describe, expect, test } from "@seatd/host/_seated-tests";
import {
  collect,
  envWith,
  LOOP_FOREVER,
  scopeNamed,
  scriptSpec,
  specOf,
  start,
} from "./_seat-launcher-fixtures.ts";
import { createBunTerminalAdapter } from "./seat-launcher.adapter.ts";

/** Ctrl-C: the byte a terminal's line discipline turns into SIGINT. */
const CTRL_C_BYTE = 0x03;
/** Bytes that no UTF-8 text holds, and NUL, so a decoder that touched the output would show. */
const NEVER_UTF8_FF = 0xff;
const NEVER_UTF8_FE = 0xfe;
const NUL_BYTE = 0x00;
const LARGE_OUTPUT_BYTES = 3_000_000;

describe("bun terminal launcher: what the process is started with", () => {
  test("starts the executable with its arguments, directory, environment and size", async () => {
    using seatProcess = await start(
      scriptSpec('echo "foo=$FOO"; pwd; stty size; echo "home=[$HOME]"', {
        cwd: "/usr",
        env: envWith(["FOO", "bar"]),
        size: { cols: 100, rows: 30 },
      }),
    );
    const output = collect(seatProcess);

    expect(await seatProcess.exited).toEqual({ code: 0, signal: undefined });

    // The process saw only the environment it was given, none of the daemon's own.
    expect(output.text().split("\r\n")).toEqual(["foo=bar", "/usr", "30 100", "home=[]", ""]);
  });

  test("a seat is born on a 256-colour terminal unless its caller names another", async () => {
    using plain = await start(scriptSpec('echo "$TERM $COLORTERM"'));
    using chosen = await start(scriptSpec('echo "$TERM $COLORTERM"', { env: envWith(["TERM", "vt100"]) }));
    // A caller that was not on a terminal itself carries `dumb`; the seat's PTY is one all the same.
    using carried = await start(
      scriptSpec('echo "$TERM $COLORTERM"', {
        env: envWith(["TERM", "dumb"], ["COLORTERM", ""]),
      }),
    );
    const outputs = [collect(plain), collect(chosen), collect(carried)];

    await Promise.all([plain.exited, chosen.exited, carried.exited]);

    expect(outputs.map((output) => output.text())).toEqual([
      "xterm-256color truecolor\r\n",
      "vt100 truecolor\r\n",
      "xterm-256color \r\n",
    ]);
  });

  test("the scope's wrapper goes before the executable", async () => {
    using seatProcess = await start(
      scriptSpec('echo "wrapped=$FROM_WRAPPER"', {
        scope: {
          scope: scopeNamed("seatd-spawn-test-00000000.scope"),
          argvPrefix: ["/usr/bin/env", "FROM_WRAPPER=yes"],
          env: {},
        },
      }),
    );
    const output = collect(seatProcess);

    expect((await seatProcess.exited).code).toBe(0);

    expect(output.text()).toBe("wrapped=yes\r\n");
  });
});

describe("bun terminal launcher: input", () => {
  test("bytes written to the process reach it as typed", async () => {
    using seatProcess = await start(specOf({}));
    const output = collect(seatProcess);

    seatProcess.write(new TextEncoder().encode("echo hi-$((6*7))\n"), "caller");
    await output.waitFor("hi-42");
    seatProcess.write(new TextEncoder().encode("exit 9\n"), "caller");

    expect(await seatProcess.exited).toEqual({ code: 9, signal: undefined });
  });

  test("a control character is read as one by the terminal", async () => {
    // The terminal turns ^C into SIGINT as the byte arrives, whatever the program is doing. The shell waits in short
    // sleeps rather than in `read`: bash 3.2, macOS `/bin/sh`, can leave a signal that lands just before a blocking
    // builtin pending for as long as that builtin blocks, and `read` has no end. `read -t` is not portable here: `sh`
    // may be dash, which has no `read -t`. The SIGINT goes to the terminal's whole foreground group, so the `sleep`
    // child takes it too; a shell with an INT trap whose foreground child a SIGINT ended runs the trap and exits 3.
    // That is measured under dash and inferred for bash 3.2.
    using seatProcess = await start(
      scriptSpec(`trap 'echo got-int; exit 3' INT; echo ready; ${LOOP_FOREVER}`),
    );
    const output = collect(seatProcess);

    await output.waitFor("ready");
    seatProcess.write(new Uint8Array([CTRL_C_BYTE]), "caller");

    expect(await seatProcess.exited).toEqual({ code: 3, signal: undefined });
    expect(output.text()).toContain("got-int");
  });
});

describe("bun terminal launcher: output", () => {
  test("output reaches the listener as the bytes the process wrote, undecoded", async () => {
    using seatProcess = await start(scriptSpec("printf '\\377\\376\\000abc'"));
    const output = collect(seatProcess);

    await seatProcess.exited;

    expect(output.chunks.every((chunk) => chunk instanceof Uint8Array)).toBe(true);
    expect([...output.bytes()]).toEqual([
      NEVER_UTF8_FF,
      NEVER_UTF8_FE,
      NUL_BYTE,
      ...new TextEncoder().encode("abc"),
    ]);
  });

  test("all of a process's output arrives before its exit does", async () => {
    using seatProcess = await start(
      scriptSpec(`head -c ${LARGE_OUTPUT_BYTES} /dev/zero | tr '\\0' x; exit 3`),
    );
    let received = 0;
    seatProcess.onData((chunk) => {
      received += chunk.length;
    });

    expect(await seatProcess.exited).toEqual({ code: 3, signal: undefined });

    expect(received).toBe(LARGE_OUTPUT_BYTES);
  });

  test("output from before the listener attached is delivered to it first, in order", async () => {
    using seatProcess = await start(scriptSpec("echo early"));
    await seatProcess.exited;

    const output = collect(seatProcess);

    expect(output.text()).toBe("early\r\n");
  });

  test("a second listener is refused", async () => {
    using seatProcess = await start(scriptSpec("exit 0"));
    seatProcess.onData(() => undefined);

    expect(() => seatProcess.onData(() => undefined)).toThrow("exactly one data listener");

    await seatProcess.exited;
  });
});

describe("bun terminal launcher: a launch that fails", () => {
  test("a missing executable is a launch failure with a reason, not a throw", async () => {
    const result = await createBunTerminalAdapter().spawn(specOf({ executable: "/nonexistent/binary" }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.kind).toBe("launchFailed");
    expect(!result.ok && result.error.reason).toContain("ENOENT");
  });

  test("a file that is not executable is a launch failure", async () => {
    const result = await createBunTerminalAdapter().spawn(specOf({ executable: "/etc/passwd" }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.reason).toContain("EACCES");
  });

  test("a missing working directory is a launch failure", async () => {
    const result = await createBunTerminalAdapter().spawn(specOf({ cwd: "/nonexistent/directory" }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.kind).toBe("launchFailed");
  });
});
