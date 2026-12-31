import { SUBPROGRAM_ADAPTER } from "@seatd/program/capabilities";
import type { Binding, Capability, Endpoint } from "@seatd/program/program";

const SEALED_PATHS_PROFILE = "sealed-paths";

function canMaskEndpoint(endpoint: Endpoint): boolean {
  if (endpoint.confinement?.provider === "wasm-v1") {
    return false;
  }
  return endpoint.template.io !== "pty" && endpoint.catalog.adapter !== SUBPROGRAM_ADAPTER;
}

function withMaskedSealedPaths(endpoint: Endpoint, sealedPaths: readonly string[]): Endpoint {
  if (sealedPaths.length === 0 || !canMaskEndpoint(endpoint)) {
    return endpoint;
  }
  if (endpoint.confinement?.provider === "isolate") {
    const merged = [...new Set([...(endpoint.confinement.deniedPaths ?? []), ...sealedPaths])].toSorted();
    return {
      ...endpoint,
      confinement: {
        ...endpoint.confinement,
        deniedPaths: merged,
      },
    };
  }
  return {
    ...endpoint,
    confinement: {
      provider: "isolate",
      profile: SEALED_PATHS_PROFILE,
      deniedPaths: [...new Set(sealedPaths)].toSorted(),
      network: "inherit",
    },
  };
}

function withMaskedBinding(binding: Binding, sealedPaths: readonly string[]): Binding {
  if (
    sealedPaths.length === 0 ||
    binding.declaration.kind === "service" ||
    binding.declaration.kind === "terminal" ||
    binding.declaration.endpoint === undefined
  ) {
    return binding;
  }
  const maskedEndpoint = withMaskedSealedPaths(binding.declaration.endpoint, sealedPaths);
  if (maskedEndpoint === binding.declaration.endpoint) {
    return binding;
  }
  return {
    ...binding,
    declaration: { ...binding.declaration, endpoint: maskedEndpoint },
  };
}

function withMaskedMember(
  member: Capability | Binding,
  sealedPaths: readonly string[],
): Capability | Binding {
  if (sealedPaths.length === 0) {
    return member;
  }
  if ("declaration" in member) {
    return withMaskedBinding(member, sealedPaths);
  }
  if (member.kind === "pipe-tool" || member.kind === "pipe-agent") {
    const maskedEndpoint = withMaskedSealedPaths(member.endpoint, sealedPaths);
    if (maskedEndpoint !== member.endpoint) {
      return { ...member, endpoint: maskedEndpoint };
    }
  }
  return member;
}

export { withMaskedBinding, withMaskedMember, withMaskedSealedPaths };
