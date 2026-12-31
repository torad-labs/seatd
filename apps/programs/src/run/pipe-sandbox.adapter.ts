import { isPathWithin } from "@seatd/host/confinement.port";
import { buildFilesystemSandboxCommand } from "@seatd/host/filesystem-sandbox.policy";
import { effectiveSandboxNetwork } from "@seatd/program/capabilities";
import type { Endpoint, EndpointTemplate } from "@seatd/program/reactions";
import {
  ensureDirectory,
  findExistingReadableTmpPaths,
  resolveSealedPath,
} from "../adapters/host-files/confined-path.adapter.ts";
import { filesystemSandboxBackend } from "../composition/platform.ts";

const ISOLATED_DIR_MARKER = "/.seatd-isolated/";

function readableTmpCandidatesFor(root: string, cwd: string, endpoint: Endpoint): readonly string[] {
  const rootReal = resolveSealedPath(root).realPath;
  const candidates: string[] = [];
  for (const arg of endpoint.template.argv) {
    if (arg.startsWith("/tmp/") && !isPathWithin(arg, rootReal)) {
      candidates.push(arg);
    }
  }
  const isolatedIdx = cwd.indexOf(ISOLATED_DIR_MARKER);
  if (isolatedIdx > 0) {
    const baseWorkspace = cwd.slice(0, isolatedIdx);
    if (baseWorkspace.startsWith("/tmp/") && !isPathWithin(baseWorkspace, rootReal)) {
      candidates.push(baseWorkspace);
    }
  }
  const envHome = process.env.HOME;
  if (envHome?.startsWith("/tmp/") && !isPathWithin(envHome, rootReal)) {
    candidates.push(envHome);
  }
  return candidates;
}

function pipeSandboxedTemplate(root: string, endpoint: Endpoint): EndpointTemplate {
  const sandbox = filesystemSandboxBackend();
  if (sandbox === undefined) {
    throw new Error(
      "confinement_unavailable: neither bwrap nor sandbox-exec is available to enforce sandbox",
    );
  }
  const cwd = ensureDirectory(endpoint.template.cwd);
  if (endpoint.confinement?.provider !== "isolate") {
    throw new Error("Expected filesystem sandbox");
  }
  const configuredDenied = endpoint.confinement.deniedPaths ?? [];
  const rawDenied = [root, ...configuredDenied];
  const sealedTargets = rawDenied.map((entry) => resolveSealedPath(entry));
  for (const target of sealedTargets) {
    if (isPathWithin(cwd, target.realPath)) {
      throw new Error(
        `confinement_invalid_spec: workspace ${cwd} lies inside denied path ${target.requestedPath}`,
      );
    }
  }
  const readableTmpPaths = findExistingReadableTmpPaths(readableTmpCandidatesFor(root, cwd, endpoint));
  const readOnlyPaths = endpoint.confinement.readOnlyPaths?.map((path) => resolveSealedPath(path).realPath);
  const wrappedArgv = buildFilesystemSandboxCommand({
    backend: sandbox.backend,
    sandboxExecutable: sandbox.executable,
    innerArgv: endpoint.template.argv,
    cwd,
    existingScratchDirs: [],
    readOnlyPaths,
    readableTmpPaths,
    sealedTargets,
    isWritableCwd: true,
    canWriteTmp: true,
    network: effectiveSandboxNetwork(endpoint),
  });
  return {
    ...endpoint.template,
    cwd,
    argv: [...wrappedArgv],
  };
}

export { pipeSandboxedTemplate };
