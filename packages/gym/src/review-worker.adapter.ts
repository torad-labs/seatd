import { pipedLaunch } from "@seatd/host/piped-launch";
import { pipeLauncher } from "@seatd/protocol/pipe-launcher";
import type { ReviewAuditInput } from "./review.types.ts";
import {
  parseJsonlFrame,
  parseReviewCliArgs,
  parseStdioReviewInput,
  type ReviewWorkerConfig,
} from "./review-cli.policy.ts";
import {
  buildReviewInnerArgv,
  checkAllowedRoots,
  checkInputsOutsideSealed,
  errorMessageOf,
  type ReviewOutcomeEnvelope,
  resolveInvocationConfig,
  type SpawnedReviewRun,
  settleProcessOutput,
  skippedEnvelope,
  validateConfigPaths,
} from "./review-command.policy.ts";
import {
  buildSanitizedChildEnv,
  classifyPath,
  createReviewScratchTmpDir,
  detectSandboxBackend,
  findExistingClaudeScratchDirs,
  findExistingTmpReadablePaths,
  readHostname,
  removeReviewScratchTmpDir,
  resolveSpliceClaudeLauncher,
} from "./review-env.adapter.ts";
import { detectRentalHost } from "./review-host.policy.ts";
import { buildConfinedReviewCommand, type ResolvedSealedPath } from "./review-sandbox.policy.ts";

const COMPILED_FS_PREFIX = "/$bunfs/";

/** How long the pipe has to end the whole review once it is told to, before it is ended itself. */
const STOP_GRACE_MS = 10_000;

/** Runs the confined review through the pipe, which ends all of it at the time limit and when this worker ends. */
async function runConfinedProcess(
  launchCommand: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly hostEnv: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
  },
): Promise<SpawnedReviewRun> {
  const { cmd, ...place } = pipedLaunch(
    pipeLauncher({ execPath: process.execPath, env: options.hostEnv, uid: process.getuid?.() }),
    {
      argv: launchCommand,
      cwd: options.cwd,
      env: options.env,
      hasInput: false,
      endWith: process.pid,
    },
  );
  const child = Bun.spawn(cmd, {
    ...place,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  let hasTimedOut = false;
  let timer = setTimeout(() => {
    hasTimedOut = true;
    child.kill("SIGTERM");
    timer = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
  }, options.timeoutMs);
  try {
    const [exitCode, stdoutText, stderrText] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { hasTimedOut, exitCode, stdoutText, stderrText };
  } finally {
    clearTimeout(timer);
  }
}

async function runSandboxedReview(options: {
  readonly config: ReviewWorkerConfig;
  readonly input: ReviewAuditInput;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly sandbox: NonNullable<ReturnType<typeof detectSandboxBackend>>;
  readonly cwdRealPath: string;
  readonly sealedTargets: readonly ResolvedSealedPath[];
  readonly allowedRoots: readonly ResolvedSealedPath[];
  readonly innerArgv: readonly string[];
}): Promise<ReviewOutcomeEnvelope> {
  const homeDir = options.env.HOME ?? "/tmp";
  let scratchTmpDir: string | undefined;
  let existingClaudeScratchDirs: readonly string[] = [];
  let readableTmpPaths: readonly string[] = [];
  if (options.sandbox.backend === "linux-bwrap") {
    [existingClaudeScratchDirs, readableTmpPaths] = await Promise.all([
      findExistingClaudeScratchDirs(homeDir),
      findExistingTmpReadablePaths(options.input, options.allowedRoots),
    ]);
  } else {
    scratchTmpDir = createReviewScratchTmpDir();
  }
  const childEnv = buildSanitizedChildEnv(options.env, homeDir, scratchTmpDir ?? "/tmp");
  try {
    const launchCommand = buildConfinedReviewCommand({
      backend: options.sandbox.backend,
      sandboxExecutable: options.sandbox.executable,
      claudeArgv: options.innerArgv,
      cwd: options.cwdRealPath,
      existingClaudeScratchDirs,
      readableTmpPaths,
      ...(scratchTmpDir !== undefined && { scratchTmpDir }),
      sealedTargets: options.sealedTargets,
      env: childEnv,
    });
    const run = await runConfinedProcess(launchCommand, {
      cwd: options.cwdRealPath,
      env: childEnv,
      hostEnv: options.env,
      timeoutMs: options.config.timeoutMs,
    });
    return settleProcessOutput(options.config, run, { sealedTargets: options.sealedTargets });
  } catch (execError) {
    return skippedEnvelope(options.config.skippedEvent, "claude-error", errorMessageOf(execError));
  } finally {
    if (scratchTmpDir !== undefined) {
      removeReviewScratchTmpDir(scratchTmpDir);
    }
  }
}

function refusePaths(
  config: ReviewWorkerConfig,
  input: ReviewAuditInput,
  resolved: {
    readonly cwd: ResolvedSealedPath;
    readonly sealedTargets: readonly ResolvedSealedPath[];
    readonly allowedRoots: readonly ResolvedSealedPath[];
  },
): ReviewOutcomeEnvelope | undefined {
  if (resolved.cwd.kind !== "directory") {
    return skippedEnvelope(
      config.skippedEvent,
      "missing-cwd",
      `working directory '${config.cwd}' is missing`,
    );
  }
  const rootViolation = checkAllowedRoots(resolved.cwd, input, resolved.allowedRoots);
  if (rootViolation !== undefined) {
    return skippedEnvelope(config.skippedEvent, "outside-read-only-roots", rootViolation);
  }
  const sealedOverlap = checkInputsOutsideSealed(resolved.cwd, input, resolved.sealedTargets);
  if (sealedOverlap !== undefined) {
    return skippedEnvelope(config.skippedEvent, "sealed-input-refused", sealedOverlap);
  }
  return undefined;
}

async function executeTrainingReview(
  baseConfig: ReviewWorkerConfig,
  input: ReviewAuditInput,
): Promise<ReviewOutcomeEnvelope> {
  const config = resolveInvocationConfig(baseConfig, input);
  const env = config.env ?? Bun.env;
  const rentalVerdict = detectRentalHost(env, {
    hostname: readHostname(config.hostname),
    ...(config.allowedHosts.length > 0 && { allowedHosts: config.allowedHosts }),
  });
  if (!rentalVerdict.isAllowed) {
    return skippedEnvelope(config.skippedEvent, rentalVerdict.reason, rentalVerdict.detail);
  }
  const badConfig = validateConfigPaths(config);
  if (badConfig !== undefined) {
    return skippedEnvelope(config.skippedEvent, "invalid-config", badConfig);
  }
  const sandbox = detectSandboxBackend();
  if (sandbox === undefined) {
    return skippedEnvelope(
      config.skippedEvent,
      "confinement-unavailable",
      "neither bwrap nor sandbox-exec is available to enforce read-only confinement",
    );
  }
  const [cwdCheck, sealedTargets, allowedRoots] = await Promise.all([
    classifyPath(config.cwd),
    Promise.all(config.sealedPaths.map((entry) => classifyPath(entry))),
    Promise.all((config.readOnlyFrom ?? []).map((entry) => classifyPath(entry))),
  ]);
  const refusal = refusePaths(config, input, { cwd: cwdCheck, sealedTargets, allowedRoots });
  if (refusal !== undefined) {
    return refusal;
  }
  let launcherArgv: readonly string[] | undefined;
  if (config.customInnerArgv === undefined) {
    launcherArgv = resolveSpliceClaudeLauncher(env);
  }
  const innerArgv = buildReviewInnerArgv(config, input, {
    homeDir: env.HOME ?? "/tmp",
    launcherArgv,
    allowedRoots,
  });
  if ("outcome" in innerArgv) {
    return innerArgv;
  }
  return await runSandboxedReview({
    config,
    input,
    env,
    sandbox,
    cwdRealPath: cwdCheck.realPath,
    sealedTargets,
    allowedRoots,
    innerArgv,
  });
}

async function runSingleReviewCli(parsed: ReturnType<typeof parseReviewCliArgs>): Promise<void> {
  let effectiveInput = parsed.singleInput;
  if (parsed.hasStdinFlag || process.stdin.isTTY !== true) {
    const stdinText = (await Bun.stdin.text()).trim();
    if (stdinText.length > 0) {
      try {
        effectiveInput = parseStdioReviewInput(stdinText, parsed.singleInput);
      } catch (stdinError) {
        const skipped = skippedEnvelope(
          parsed.config.skippedEvent,
          "invalid-request",
          errorMessageOf(stdinError),
        );
        await Bun.stdout.write(`${JSON.stringify(skipped)}\n`);
        return;
      }
    }
  }
  const single = await executeTrainingReview(parsed.config, effectiveInput);
  await Bun.stdout.write(`${JSON.stringify(single)}\n`);
}

async function handleJsonlLine(rawLine: string, config: ReviewWorkerConfig): Promise<void> {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return;
  }
  try {
    const frame = parseJsonlFrame(trimmed);
    const envelope = await executeTrainingReview(config, frame.input);
    await Bun.stdout.write(`${JSON.stringify({ id: frame.requestId, ...envelope })}\n`);
  } catch (frameError) {
    const skipped = skippedEnvelope(config.skippedEvent, "invalid-request", errorMessageOf(frameError));
    await Bun.stdout.write(`${JSON.stringify({ id: "", ...skipped })}\n`);
  }
}

async function runReviewWorkerCli(argv: readonly string[]): Promise<void> {
  const parsed = parseReviewCliArgs(argv);
  if (!parsed.isJsonl) {
    await runSingleReviewCli(parsed);
    return;
  }
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  async function pump(carry: string): Promise<void> {
    const chunk = await reader.read();
    if (chunk.done) {
      if (carry.trim().length > 0) {
        await handleJsonlLine(carry, parsed.config);
      }
      return;
    }
    const combined = carry + decoder.decode(chunk.value, { stream: true });
    const lines = combined.split("\n");
    const remainder = lines.pop() ?? "";
    await lines.reduce<Promise<void>>(
      (chain, line) => chain.then(() => handleJsonlLine(line, parsed.config)),
      Promise.resolve(),
    );
    await pump(remainder);
  }
  await pump("");
}

if (!import.meta.path.startsWith(COMPILED_FS_PREFIX) && Bun.main === import.meta.path) {
  await runReviewWorkerCli(Bun.argv.slice(2));
}

export { executeTrainingReview, runReviewWorkerCli };
