import { expect, test } from "bun:test";

const CUSTOM_AUTH = "SEATD_TEST_CUSTOM_AUTH";
const REPORT = "SEATD_TEST_PS_REPORT";
const CREDENTIALS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  CUSTOM_AUTH,
];

test("the stop helper's ps child receives none of the translator's Claude credentials", async () => {
  const bun = Bun.which("bun");
  if (bun === null) {
    throw new Error("bun is not on PATH");
  }
  const dir = `/tmp/seatd-stop-env-${crypto.randomUUID()}`;
  const ps = `${dir}/ps`;
  const report = `${dir}/report`;
  const env = Object.fromEntries(CREDENTIALS.map((name) => [name, "synthetic"]));
  env.CLAUDE_CODE_HOST_AUTH_ENV_VAR = CUSTOM_AUTH;
  env[REPORT] = report;
  env.PATH = `${dir}:${Bun.env.PATH ?? "/usr/bin:/bin"}`;
  const adapter = new URL("./acp-command-stop.adapter.ts", import.meta.url);
  try {
    await Bun.write(
      ps,
      `#!/bin/sh
for name in ${[...CREDENTIALS, REPORT].join(" ")}; do
  if /usr/bin/printenv "$name" >/dev/null; then printf '%s\\n' "$name"; fi
done > "$SEATD_TEST_PS_REPORT"
`,
    );
    await Bun.$`chmod 700 ${ps}`.quiet();
    // Give the real adapter its own environment so the concurrent test runner's environment never changes.
    const child = Bun.spawn({
      cmd: [
        bun,
        "-e",
        `import { stopCommandUnder } from ${JSON.stringify(adapter.href)}; await stopCommandUnder({ rootPid: 0, witnessDir: undefined }, { taskId: "unused", command: "unused" });`,
      ],
      env,
      stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
    expect(await Bun.file(report).text()).toBe(`${REPORT}\n`);
  } finally {
    await Bun.$`rm -rf ${dir}`.quiet();
  }
});
