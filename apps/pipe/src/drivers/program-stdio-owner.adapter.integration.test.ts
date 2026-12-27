import { expect, test } from "bun:test";

const WHITESPACE = /\s+/u;
const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
test("cancel after shell exit stops its remaining stdout writer before the next command", async () => {
  const command = `
    read -r mode
    echo "$$"
    if [ "$mode" = old ]; then
      (sleep 0.2; echo ready >&2; sleep 2; echo stale) &
    else
      echo successor
    fi
    exit 0
  `;
  const child = Bun.spawn([process.execPath, ENTRY, "--program-stdio", "/bin/sh", "-c", command], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  try {
    for (const id of ["old", "next"]) {
      const frame = { id, arguments: { mode: id }, mapping: { stdin: { field: "mode" } } };
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    }
    await child.stdin.flush();
    const started = JSON.parse(decoder.decode((await reader.read()).value));
    expect(started).toMatchObject({ id: "old", event: "started" });
    expect(started.pid).toBeNumber();
    const ready = await child.stderr.getReader().read();
    expect(decoder.decode(ready.value)).toContain("ready");
    const table = Bun.spawnSync(["ps", "-A", "-o", "pid="]);
    expect(table.exitCode).toBe(0);
    expect(table.stdout.toString().trim().split(WHITESPACE)).not.toContain(String(started.pid));
    child.stdin.write('{"cancel":"old"}\n{"cancel":"old"}\n');
    await child.stdin.end();
    let output = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      output += decoder.decode(part.value, { stream: true });
    }
    expect(await child.exited).toBe(0);
    const frames = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(frames).toMatchObject([
      { id: "old", cancelled: true, exitCode: 0, fields: { pid: started.pid, stdout: `${started.pid}\n` } },
      { id: "next", event: "started" },
      { id: "next", exitCode: 0, fields: { stdout: expect.stringContaining("successor") } },
    ]);
  } finally {
    child.kill();
  }
});
