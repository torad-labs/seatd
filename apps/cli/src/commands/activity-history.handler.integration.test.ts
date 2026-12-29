import { expect, test } from "bun:test";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";

const TOKEN_LENGTH = 64;
const RECORDED_MS = 1_800_000;
/** Wider than an hour's strip and its indent, and far narrower than the minutes asked for. */
const WIDEST = 100;

test("a window far longer than the record draws a strip no longer than an hour, and prints as JSON", async () => {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-history-${crypto.randomUUID()}`;
  await Bun.write(`${root}/host.token`, "a".repeat(TOKEN_LENGTH));
  const since = Date.now() - RECORDED_MS;
  const history = { seat: "api", since, held: { state: "working", at: since }, changes: [] };
  const daemon = startDaemon(
    { ok: true, result: { seats: [history] } },
    { root, verb: "activityHistory", capabilities: ["activity-history"] },
  );
  const run = async (...globals: readonly string[]): Promise<readonly string[]> => {
    const out: string[] = [];
    const code = await runSeatd({
      argv: [...globals, "--root", root, "activity-history", "api", "--since", "10000000000"],
      environment: {
        env: {},
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): void => {
            out.push(line);
          },
          err: (line: string): never => {
            throw new Error(line);
          },
        },
        readStdin: async () => "",
      },
    });
    expect(code).toBe(EXIT_CODE.ok);
    return out;
  };
  try {
    const drawn = await run();
    expect(drawn.join("\n")).toContain("api");
    expect(Math.max(...drawn.map((line) => line.length))).toBeLessThan(WIDEST);
    expect(JSON.parse((await run("--json"))[0] ?? "")).toMatchObject({ result: { seats: [history] } });
  } finally {
    daemon.stop();
    Bun.spawnSync(["rm", "-rf", "--", root]);
  }
});
