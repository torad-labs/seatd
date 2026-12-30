import { ownershipFindings } from "./pipe-ownership.ts";

const issues: string[] = await ownershipFindings(process.cwd());
if (issues.length > 0) {
  console.error(issues.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Pipe ownership contract passed");
}
