import { expect, setDefaultTimeout, test } from "bun:test";
import { LIBRARY_FILE_NAME } from "../packages/screen-engine/src/rio-screen-library.ts";
import { runToEnd, setUp, withTree } from "./_temp-tree.ts";

const BUILD_TIMEOUT_MS = 120_000;
setDefaultTimeout(BUILD_TIMEOUT_MS);

const BUILD = Bun.fileURLToPath(new URL("build.ts", import.meta.url));
const CLI = Bun.fileURLToPath(new URL("../apps/cli/src/cli/seatd-entry.ts", import.meta.url));
const SOURCE = 'import { end, workflow } from "@seatd/workflow"; export default workflow("smoke", end());';
const INPUT = "source $literal.ts";
const PLAN = "plan ; literal.json";

test("the standalone archive compiles a project with its embedded SDK and no screen library", async () => {
  await withTree({ [INPUT]: SOURCE }, async (cwd) => {
    await setUp([process.execPath, BUILD, "--out", cwd, "--archive", "standalone", "seatd-workflows"], {
      cwd,
    });
    await setUp(["tar", "-xzf", "standalone.tar.gz"], { cwd });
    const program = `${cwd}/standalone/seatd-workflows`;
    expect(await Bun.file(`${cwd}/standalone/${LIBRARY_FILE_NAME}`).exists()).toBe(false);
    const options = { cwd, env: {} };
    await setUp([program, "client", "build", INPUT, "-o", PLAN], options);
    expect(await Bun.file(`${cwd}/${PLAN}`).json()).toMatchObject({ name: "smoke" });
    await setUp([program, "client", "check", PLAN], options);
  });
});

test("the source CLI runs the same client outside the checkout and preserves literal file names", async () => {
  await withTree({ [INPUT]: SOURCE }, async (cwd) => {
    const program = [process.execPath, CLI, "--json", "--no-color", "workflow"];
    const options = { cwd, env: {} };
    await setUp([...program, "build", INPUT, "-o", PLAN], options);
    expect(await Bun.file(`${cwd}/${PLAN}`).json()).toMatchObject({ name: "smoke" });
    await setUp([...program, "check", PLAN], options);
    const bad = await runToEnd([...program, "check", INPUT], options);
    expect(bad.exit).not.toBe(0);
  });
});
