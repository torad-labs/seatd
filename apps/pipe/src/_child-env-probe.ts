import type { AcpAnswer, AcpConnection } from "./acp/acp.types.ts";

const CHECKED_NAMES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "SEATD_TEST_CUSTOM_AUTH",
  "SEATD_TEST_KEEP",
];

function probeScript(): string {
  const checks = CHECKED_NAMES.map(
    (name) =>
      `if [ "\${${name}+x}" = x ]; then present="$present$separator"'${JSON.stringify(name)}'; separator=,; fi`,
  );
  return [
    "#!/bin/sh",
    "IFS= read -r request || exit 1",
    'present=""',
    'separator=""',
    ...checks,
    `printf '{"jsonrpc":"2.0","id":1,"result":{"present":[%s]}}\\n' "$present"`,
    "",
  ].join("\n");
}

async function probeChildEnv(
  start: (binary: string, env: Record<string, string>) => AcpConnection | undefined,
): Promise<AcpAnswer | undefined> {
  const dir = `/tmp/seatd-child-env-${crypto.randomUUID()}`;
  const binary = `${dir}/probe`;
  const env = Object.fromEntries(CHECKED_NAMES.map((name) => [name, "synthetic"]));
  env.CLAUDE_CODE_HOST_AUTH_ENV_VAR = "SEATD_TEST_CUSTOM_AUTH";
  try {
    await Bun.write(binary, probeScript());
    await Bun.$`chmod 700 ${binary}`.quiet();
    const connection = start(binary, env);
    try {
      return await connection?.request("probe", {});
    } finally {
      connection?.close();
    }
  } finally {
    await Bun.$`rm -rf ${dir}`.quiet();
  }
}

export { probeChildEnv };
