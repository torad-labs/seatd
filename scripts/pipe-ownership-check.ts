import { ownershipFindings } from "./pipe-ownership.ts";

// The structural check and the failure traces run independently. Always
// report both, even when one of them already disqualifies the change.
const issues: string[] = await ownershipFindings(process.cwd());
if (issues.length > 0) {
  console.error(issues.join("\n"));
}
const traces = Bun.spawnSync(
  ["bun", "test", "./apps/pipe/src/drivers/agy/agy-owner-boundary.integration.test.ts"],
  { stdout: "inherit", stderr: "inherit" },
);
if (issues.length > 0 || traces.exitCode !== 0) {
  process.exitCode = 1;
} else {
  console.log("Pipe ownership contract passed");
}
