/** Real user-systemd acceptance; never uses the production daemon or its state. */
import {
  newScopeProofRig,
  requireProof,
  runCommand,
  type ScopeProofOptions,
  type ScopeProofRig,
} from "./systemd-scope-rig.ts";
import { exercise } from "./systemd-scope-scenario.ts";

const HELP =
  "bun scripts/systemd-acceptance/accept-systemd-scopes.ts (--source | --installed /absolute/bin-dir) --report /absolute/report.json";

function readOptions(argv: readonly string[]): ScopeProofOptions {
  const args = [...argv];
  const mode = args.shift();
  let binaries: string | undefined;
  if (mode === "--installed") {
    binaries = args.shift();
  }
  requireProof(mode === "--source" || mode === "--installed", HELP);
  requireProof(mode === "--source" || binaries?.startsWith("/") === true, HELP);
  requireProof(args.shift() === "--report", HELP);
  const report = args.shift();
  requireProof(report?.startsWith("/") === true && args.length === 0, HELP);
  if (mode === "--source") {
    return { mode: "source", binaries, report };
  }
  return { mode: "installed", binaries, report };
}

function foreignServices(): Promise<string> {
  return runCommand([
    "systemctl",
    "--user",
    "show",
    "seatd.service",
    "seatd-holder.service",
    "seatd-web.service",
    "--property=Id,MainPID,ActiveState,InvocationID",
  ]);
}

async function provenance(options: ScopeProofOptions): Promise<unknown> {
  if (options.mode === "source") {
    return {
      mode: "source",
      head: (await runCommand(["git", "rev-parse", "HEAD"])).trim(),
      dirtyPaths: (await runCommand(["git", "status", "--porcelain"]))
        .split("\n")
        .filter((line) => line !== ""),
      isInstalledReleaseProof: false,
    };
  }
  const hashes = await Promise.all(
    ["seatd-daemon", "seatd-holder", "seatd", "libseatd_screen.so"].map(
      async (name): Promise<readonly [string, string]> => {
        const bytes = await Bun.file(`${options.binaries}/${name}`).arrayBuffer();
        return [name, new Bun.CryptoHasher("sha256").update(bytes).digest("hex")];
      },
    ),
  );
  return { mode: "installed", binaries: options.binaries, hashes: Object.fromEntries(hashes) };
}

async function verifyArtifacts(options: ScopeProofOptions, evidence: Record<string, unknown>): Promise<void> {
  if (options.mode === "installed") {
    const after = await provenance(options);
    evidence.afterProvenance = after;
    requireProof(
      JSON.stringify(evidence.provenance) === JSON.stringify(after),
      "Installed artifacts changed during acceptance",
    );
  }
}

async function main(): Promise<void> {
  const options = readOptions(Bun.argv.slice(2));
  const beforeProvenance = await provenance(options);
  const evidence: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    provenance: beforeProvenance,
    isRealUserSystemd: true,
  };
  const foreignBefore = await foreignServices();
  let rig: ScopeProofRig | undefined;
  let failure: unknown;
  try {
    rig = await newScopeProofRig(options);
    evidence.units = { daemon: rig.daemonUnit, holder: rig.holderUnit, seat: rig.seat };
    await exercise(rig, evidence);
  } catch (error) {
    failure = error;
    evidence.error = String(error);
    if (rig !== undefined) {
      evidence.journal = await runCommand([
        "journalctl",
        "--user",
        "-u",
        rig.daemonUnit,
        "-u",
        rig.holderUnit,
        "--no-pager",
        "-n",
        "60",
      ]).catch(String);
    }
  } finally {
    try {
      await rig?.cleanup();
      evidence.isCleaned = true;
    } catch (error) {
      failure ??= error;
      evidence.cleanupError = String(error);
    }
    const foreignAfter = await foreignServices();
    evidence.foreignServices = {
      before: foreignBefore,
      after: foreignAfter,
      isUnchanged: foreignBefore === foreignAfter,
    };
    if (foreignBefore !== foreignAfter) {
      failure ??= new Error("Pre-existing production service identity changed during acceptance");
    }
    await verifyArtifacts(options, evidence).catch((error: unknown): void => {
      failure ??= error;
      evidence.provenanceError = String(error);
    });
    evidence.finishedAt = new Date().toISOString();
    evidence.isPassed = failure === undefined;
    await Bun.write(options.report, `${JSON.stringify(evidence, undefined, 2)}\n`);
  }
  if (failure !== undefined) {
    throw failure;
  }
  console.log(`Real systemd scope acceptance passed (${options.mode}); ${options.report}`);
}

await main();
