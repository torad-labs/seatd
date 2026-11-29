import { type HolderExitCode, runHolder } from "#composition/holder-root.ts";
import { holderHost } from "#composition/platform.ts";

/*
 * A test-only composition of the real holder, given no terminal evidence: the holder a host with none runs, as macOS
 * does (.dev/plans/macos-support, milestone 06). It differs from `main.ts` in that one choice alone.
 */

const code: HolderExitCode = await runHolder({
  env: process.env,
  pid: process.pid,
  evidenceFor: (): undefined => undefined,
  hostFor: holderHost,
});
process.exit(code);
