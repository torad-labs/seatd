import { type ProgramPlan, verifyReactions } from "@seatd/program/reactions";

// Rebuild the serialized plan in a fresh program runtime, without the author's in-memory declarations.
if (process.argv[1] === import.meta.path) {
  const plan: ProgramPlan = await Bun.stdin.json();
  await Bun.write(Bun.stdout, JSON.stringify(verifyReactions(plan, plan.objective)));
}

function verifiedPlan(plan: ProgramPlan): ProgramPlan {
  const result = Bun.spawnSync([process.execPath, "--no-install", import.meta.path], {
    stdin: new TextEncoder().encode(JSON.stringify(plan)),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success) {
    throw new Error(result.stderr.toString());
  }
  const verified: ProgramPlan = JSON.parse(result.stdout.toString());
  return verified;
}

export { verifiedPlan };
