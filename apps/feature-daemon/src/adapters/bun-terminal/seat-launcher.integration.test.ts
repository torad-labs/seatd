import { describe, expect, test } from "@seatd/host/_seated-tests";
import { collect, envWith, scopeNamed, scriptSpec, specOf, start } from "./_seat-launcher-fixtures.ts";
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
      scriptSpec('echo "foo=$FOO"; pwd; stty size; echo "home=[$HOME]"; echo "$TERM $COLORTERM"', {
        cwd: "/usr",
        env: envWith(["FOO", "bar"]),
        size: { cols: 100, rows: 30 },
      }),
    );
    const output = collect(seatProcess);

    expect(await seatProcess.exited).toEqual({ code: 0, signal: undefined });

    // The process saw only the environment it was given, none of the daemon's own.
    expect(output.text().split("\r\n")).toEqual([
      "foo=bar",
      "/usr",
      "30 100",
      "home=[]",
      "xterm-256color truecolor",
      "",
    ]);
  });

  test("a nonterminal caller's dumb TERM gets a PTY default but an empty COLORTERM is honored", async () => {
    using seatProcess = await start(
      scriptSpec('echo "$TERM $COLORTERM"', { env: envWith(["TERM", "dumb"], ["COLORTERM", ""]) }),
    );
    const output = collect(seatProcess);
    expect((await seatProcess.exited).code).toBe(0);
    expect(output.text()).toBe("xterm-256color \r\n");
  });

  test("the scope's wrapper goes before the executable", async () => {
    using seatProcess = await start(
      scriptSpec('echo "wrapped=$FROM_WRAPPER"; echo "$TERM $COLORTERM"', {
        env: envWith(["TERM", "vt100"]),
        scope: {
          scope: scopeNamed("seatd-spawn-test-00000000.scope"),
          argvPrefix: ["/usr/bin/env", "FROM_WRAPPER=yes"],
          env: {},
        },
      }),
    );
    const output = collect(seatProcess);

    expect((await seatProcess.exited).code).toBe(0);

    expect(output.text()).toBe("wrapped=yes\r\nvt100 truecolor\r\n");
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
    // The terminal turns ^C into SIGINT for its foreground group as the byte arrives. The program is `cat`, which leaves
    // SIGINT alone and starts nothing, so the kernel ends it. A shell with a trap can miss one: macOS's bash 3.2 loses a
    // SIGINT that comes as it starts a child, about once in 5,000 on an idle Mac, and then goes on for good.
    using seatProcess = await start(specOf({ executable: "/bin/cat" }));
    const output = collect(seatProcess);

    // Once echoed by the terminal and once said by `cat`, which has the terminal by then.
    seatProcess.write(new TextEncoder().encode("ready\n"), "caller");
    await output.waitFor("ready\r\nready\r\n");
    seatProcess.write(new Uint8Array([CTRL_C_BYTE]), "caller");

    expect(await seatProcess.exited).toEqual({ code: undefined, signal: "SIGINT" });
  });
});

describe("bun terminal launcher: output", () => {
  test("a listener attached after exit receives the buffered bytes in order, undecoded", async () => {
    using seatProcess = await start(scriptSpec("echo early; printf '\\377\\376\\000abc'"));
    await seatProcess.exited;

    const output = collect(seatProcess);
    expect(output.chunks.every((chunk) => chunk instanceof Uint8Array)).toBe(true);
    expect([...output.bytes()]).toEqual([
      ...new TextEncoder().encode("early\r\n"),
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

    expect(() => seatProcess.onData(() => undefined)).toThrow("exactly one data listener");
    expect(await seatProcess.exited).toEqual({ code: 3, signal: undefined });

    expect(received).toBe(LARGE_OUTPUT_BYTES);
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
