import { expect, test } from "bun:test";
import { Broker } from "../src/adapters/sqlite/broker.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { runConfinedOs } from "../src/run/confined-os.adapter.ts";
import { createHostFixture } from "./_confined-k3.ts";

const CREDENTIALS = /SEATD_BROKER_FD|SEATD_ROOT|SEATD_TOKEN/u;
const LIMIT_MS = 20_000;

test(
  "a bare confined binary receives data, not a broker credential, and cannot select its verdict",
  async () => {
    const fixture = await createHostFixture();
    try {
      using store = new WorkflowStore(`${fixture.seatdRoot}/workflows.sqlite`);
      const broker = new Broker(store.db);
      const binding = {
        run: "plain",
        realm: "private",
        launchKey: "convert",
        epoch: 1,
        action: "convert",
        operationId: "convert-1",
        deadlineMs: Date.now() + LIMIT_MS,
      };
      const launch = {
        workspace: fixture.workspace,
        deniedPaths: [fixture.seatdRoot, fixture.graderDir],
        homeDir: fixture.fakeHome,
        argv: ["/usr/bin/tr", "a-z", "A-Z"],
        stdin: '{"outcome":"failed"}\n',
      };
      const result = await runConfinedOs(broker, { binding, launch });
      expect(result.stdout).toBe('{"OUTCOME":"FAILED"}\n');
      expect(JSON.parse(result.artifact?.content ?? "null")).toMatchObject({
        outcome: "process.ok",
        fields: { exitCode: 0, stdout: result.stdout },
      });
      expect(broker.grants.boundArtifact(binding.run, binding.operationId)).toEqual(result.artifact);
      const limit = 512;
      const repetitions = 60_000;
      const input = '𝄞"'.repeat(repetitions);
      const large = await runConfinedOs(broker, {
        binding: { ...binding, launchKey: "long", operationId: "long-1", maxArtifactBytes: limit },
        launch: { ...launch, argv: ["/bin/cat"], stdin: input },
      });
      const content = large.artifact?.content ?? "";
      expect(byteLength(content)).toBeLessThanOrEqual(limit);
      const { fields } = JSON.parse(content);
      expect(fields).toMatchObject({
        truncated: true,
        outputBytes: byteLength(input),
        outputDigest: Bun.CryptoHasher.hash("sha256", input, "hex"),
      });
      expect(fields.stdout.length).toBeGreaterThan(0);
      expect(input.startsWith(fields.stdout)).toBe(true);
      expect(fields.stdout.isWellFormed()).toBe(true);
      const environment = await runConfinedOs(broker, {
        binding: { ...binding, launchKey: "environment", operationId: "environment-1" },
        launch: { ...launch, argv: ["/usr/bin/env"], stdin: "" },
      });
      expect(environment.exitCode).toBe(0);
      expect(environment.stdout).not.toMatch(CREDENTIALS);
    } finally {
      fixture.cleanup();
    }
  },
  LIMIT_MS,
);

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
