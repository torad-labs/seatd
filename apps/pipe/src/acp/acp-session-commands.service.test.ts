import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import type { DiscoveredSkills } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop commands on an `agy` session answered as Claude Code answers them: a rename is written as Claude Code's
 * title line, a skills reload reads the disk again, a file rewind says there is nothing to rewind, and a command agy
 * cannot do is refused as unsupported with why, never answered with an empty success. What another `agy` answers is in
 * `acp-aside.service.test.ts`.
 */

test("rename, reload skills, rewind files, and commands agy cannot do are each answered as a native session would", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  let reads = 0;
  const discoverSkills = (): Promise<DiscoveredSkills> => {
    reads += 1;
    return Promise.resolve({
      commands: [{ name: `skill-${reads}`, description: "A skill", hint: "" }],
      skillNames: [`skill-${reads}`],
    });
  };
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, discoverSkills }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("rename-1", { subtype: "rename_session", title: "Agy probe" }));
  stdin.push(controlLine("reload-1", { subtype: "reload_skills" }));
  stdin.push(
    controlLine(
      "rewind-1",
      wireObject([
        ["subtype", "rewind_files"],
        ["user_message_id", "u-1"],
      ]),
    ),
  );
  stdin.push(controlLine("plan-1", { subtype: "get_plan" }));
  stdin.push(controlLine("seed-1", { subtype: "seed_read_state", path: "a.ts", mtime: 1 }));
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "rename-1")).toMatchObject({ response: { subtype: "success" } });
  expect(harness.transcriptLines.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({ type: "custom-title", customTitle: "Agy probe" }),
  );
  expect(findControlReply(harness.emitted, "reload-1")).toMatchObject({
    response: { response: { skills: [expect.objectContaining({ name: "skill-2" })] } },
  });
  expect(findControlReply(harness.emitted, "rewind-1")).toMatchObject({
    response: { subtype: "success", response: { canRewind: false } },
  });
  expect(findControlReply(harness.emitted, "plan-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("get_plan is not offered on agy") },
  });
  expect(JSON.stringify(findControlReply(harness.emitted, "plan-1"))).toContain("unsupported_request");
  expect(findControlReply(harness.emitted, "seed-1")).toMatchObject({ response: { subtype: "success" } });
});
