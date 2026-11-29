import { createClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";

const mode = Bun.spawnSync(["stty", "raw", "-echo"], { stdin: "inherit" });
if (mode.exitCode !== 0) {
  throw new Error("Could not put the box terminal into raw mode");
}

const box = createClaudeBox({
  columns: 80,
  rows: 24,
  emit: (chunk: Uint8Array): void => {
    process.stdout.write(chunk);
  },
});
box.setBox("unfinished draft");

let count = 0;
for await (const chunk of Bun.stdin.stream()) {
  box.input(chunk);
  const turns = box.turns();
  if (count !== turns.length) {
    count = turns.length;
    await Bun.write("inbox-turns.json", JSON.stringify(turns));
  }
}
