import { createClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";

const TURNS = "inbox-turns.json";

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
    // A test reads the list as soon as the file exists. Written in place, the file exists empty before its bytes
    // land, so the list is written beside it and moved over: a reader sees a whole list or none, never a part.
    await Bun.write(`${TURNS}.next`, JSON.stringify(turns));
    const moved = Bun.spawnSync(["mv", "-f", `${TURNS}.next`, TURNS], { stdin: "ignore", stdout: "ignore" });
    if (moved.exitCode !== 0) {
      throw new Error(`Could not move the turn list into place: ${moved.stderr.toString()}`);
    }
  }
}
