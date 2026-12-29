/*
 * How a seatd program tells that a build compiled it, and into which kind of executable: its own modules then sit under
 * one root inside the executable, and `scripts/build.ts` gives the multi-call `seatd` binary a define of its own.
 */

/** The define `scripts/build.ts` gives the multi-call binary alone (`SEATD_BUILD_DEFINE`). */
declare const SEATD_MULTICALL: boolean | undefined;

/** Where a compiled program's own modules sit inside its executable: what a module's `import.meta.dir` starts with. */
const COMPILED_MODULE_ROOT = "/$bunfs/";

/** Whether this program is the multi-call `seatd` binary, which holds every program behind a subcommand. */
function isMulticallBinary(): boolean {
  return typeof SEATD_MULTICALL === "boolean" && SEATD_MULTICALL;
}

export { COMPILED_MODULE_ROOT, isMulticallBinary };
