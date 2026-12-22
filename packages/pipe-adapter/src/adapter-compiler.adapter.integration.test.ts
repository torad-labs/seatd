import { expect, test } from "bun:test";
import { buildAdapter } from "./adapter-compiler.adapter.ts";

const SOURCE = `import { type AdapterAction, type ProgramRun, runAdapter } from "@seatd/pipe-adapter";
import { word } from "./word.ts";
await runAdapter({
  catalog: { adapter: "echo", revision: "1", interfaces: ["progress@1"], evidenceKinds: ["protocol"],
    facts: { progress: { type: "object" } }, actions: { say: { type: "object" } } },
  open: (run: ProgramRun) => ({
    line: (line: string) => { run.fact("progress", { metric: word, value: Number(line) }); },
    act: (action: AdapterAction) => { run.write(action.payload); return undefined; },
  }),
});`;

test("an adapter's own project needs nothing of seatd's, and what is built speaks the protocol", async () => {
  const dir = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-pipe-adapter.XXXXXXXX"]).stdout.toString().trim();
  try {
    await Bun.write(`${dir}/echo.ts`, SOURCE);
    await Bun.write(`${dir}/word.ts`, 'export const word = "loss";');
    const out = `${dir}/built/echo.js`;
    await Bun.write(out, await buildAdapter(`${dir}/echo.ts`));
    const requests = [
      { sequence: 1, generation: 1, kind: "initialize" },
      { sequence: 2, generation: 1, kind: "output", chunk: "0.5\n", isFinal: false },
      {
        sequence: 3,
        generation: 1,
        kind: "action",
        action: { id: "a", actor: "me", name: "say", payload: { text: "hi" } },
      },
    ];
    const child = Bun.spawn([process.execPath, out], {
      stdin: new TextEncoder().encode(requests.map((request) => `${JSON.stringify(request)}\n`).join("")),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [text, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: "" });
    const [catalog, opened, read, acted] = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(catalog.adapter).toBe("echo");
    expect(opened).toEqual({ sequence: 1, facts: [], input: [], outcome: "accepted" });
    expect(read.facts).toMatchObject([{ name: "progress", payload: { metric: "loss", value: 0.5 } }]);
    expect(acted.input).toEqual(['{"text":"hi"}\n']);
  } finally {
    Bun.spawnSync(["rm", "-rf", dir]);
  }
});
