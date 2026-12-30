import { ownFolder, owning } from "../acp/_acp-owned-processes.ts";
import { runtimeEnvOf } from "../acp/_acp-reconnect-scene.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
async function directClient(
  frames: readonly JsonRecord[],
): Promise<{ readonly lines: readonly JsonRecord[]; readonly path: string }> {
  const folder = `/tmp/sd-direct-${crypto.randomUUID()}`;
  ownFolder(folder);
  const root = (await realPathOf(folder)) ?? folder;
  const child = owning(
    Bun.spawn({
      cmd: [process.execPath, PIPE, "--agy", "--agy-wire=direct", `--agy-bin=${root}/uninstalled`],
      cwd: root,
      env: runtimeEnvOf(root),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const out = new Response(child.stdout).text();
  const err = new Response(child.stderr).text();
  for (const frame of frames) {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  }
  await child.stdin.end();
  const [status, printed, errors] = await Promise.all([child.exited, out, err]);
  const path = errors
    .split("\n")
    .find((line) => line.includes("private exchange journal "))
    ?.split("journal ")
    .at(-1);
  if (status !== 0 || path === undefined) {
    throw new Error(errors);
  }
  const lines = printed
    .trim()
    .split("\n")
    .map((line) => parseJsonRecordLine(line) ?? {});
  return { lines, path };
}

export { directClient };
