/**
 * A program the benchmark daemon's tests start in the daemon's place, to make what the benchmark waits for never come.
 * `deaf` publishes its host token and then ignores TERM, `silent` never publishes one, `stuck` never publishes one and
 * ignores TERM too, `dies` exits at once. The second argument is a folder the test owns: the stand-in writes a file named
 * for its pid there first, so that the test can end it by that pid whatever the run it served did.
 */
import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";

const DIED_CODE = 3;
const KEEP_ALIVE_MS = 60_000;
const [behavior, registry] = Bun.argv.slice(2);

if (registry !== undefined) {
  await Bun.write(`${registry}/${process.pid}`, "");
}

if (behavior === "dies") {
  process.exit(DIED_CODE);
}
if (behavior === "deaf" || behavior === "stuck") {
  process.on("SIGTERM", () => undefined);
}
if (behavior === "deaf") {
  await Bun.write(`${Bun.env[SEATD_VARIABLE.root.current]}/host.token`, "token\n");
}
setInterval(() => undefined, KEEP_ALIVE_MS);
