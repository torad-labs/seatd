import { err, ok, type Result } from "#kernel/result.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import type { DeclarationsFailure } from "./declarations-failure.service.ts";
import type { DeclaredHarness } from "./harness-rules.port.ts";
import { isLocalEndpoint, LOCAL_ENDPOINT_RULE } from "./local-endpoint.policy.ts";

/** What a declaration of `provider` is judged on for its endpoint. */
interface EndpointDeclaration {
  readonly provider: string;
  readonly harness: DeclaredHarness | undefined;
  readonly endpointProviders: readonly string[];
  readonly given: string | undefined;
  readonly existing: StoredDeclaration | undefined;
}

/** The fields of a declaration that belong to its provider, beyond the endpoint. */
interface ProviderFields {
  readonly model: string | undefined;
  readonly extraArgs: readonly string[];
  readonly harnessSessionId: string | undefined;
}

/** The endpoint the stored declaration keeps, when it is a declaration of the same provider. */
function storedEndpointOf(existing: StoredDeclaration | undefined, provider: string): string | undefined {
  if (existing?.provider === provider) {
    return existing.endpoint;
  }
  return undefined;
}

/** A provider that takes no endpoint carries none, and naming one for it is refused. */
function endpointRefusedFor(input: EndpointDeclaration): Result<string | undefined, DeclarationsFailure> {
  if (input.given === undefined) {
    return ok(undefined);
  }
  return err({
    kind: "malformed",
    reason: `an endpoint is declared only for provider ${input.endpointProviders.join(" or ")}, not ${input.provider}`,
  });
}

/** Whether the provider's harness takes a declared loopback endpoint. */
export function takesEndpoint(harness: DeclaredHarness): boolean {
  return harness.endpointEnvKey !== undefined;
}

/**
 * Endpoint support is optional profile data. Only an explicitly supplied or previously declared
 * endpoint is checked; describing an endpoint variable never makes a command require one.
 */
export function declaredEndpoint(
  input: EndpointDeclaration,
): Result<string | undefined, DeclarationsFailure> {
  const { provider, given, existing } = input;
  if (input.harness === undefined || !takesEndpoint(input.harness)) {
    return endpointRefusedFor(input);
  }
  const endpoint = given ?? storedEndpointOf(existing, provider);
  if (endpoint === undefined) {
    return ok(undefined);
  }
  if (!isLocalEndpoint(endpoint)) {
    return err({ kind: "malformed", reason: LOCAL_ENDPOINT_RULE });
  }
  return ok(endpoint);
}

/**
 * What a declaration of `provider` keeps from the stored row for the fields the call leaves out
 * (§2.2). The model, the extra args and the harness session are the stored provider's: its model
 * name, its flags, and a conversation its harness keeps. Declaring the seat as another provider drops
 * them, as it drops the endpoint, so a seat never runs with another harness's flags or resumes another
 * harness's conversation. Effort is display and scheduling only, so it is kept whatever the provider.
 */
export function providerFieldsKept(
  existing: StoredDeclaration | undefined,
  provider: string,
): ProviderFields {
  if (existing === undefined || existing.provider !== provider) {
    return { model: undefined, extraArgs: [], harnessSessionId: undefined };
  }
  return {
    model: existing.model,
    extraArgs: existing.extraArgs,
    harnessSessionId: existing.harnessSessionId,
  };
}

/**
 * Recheck a declared endpoint before handing it to a process. An absent endpoint leaves the program's
 * own configuration in charge, just as a launch with no profile does.
 */
export function endpointStartRefusal(
  declaration: StoredDeclaration,
  harness: DeclaredHarness | undefined,
): string | undefined {
  if (harness === undefined || !takesEndpoint(harness)) {
    return undefined;
  }
  if (declaration.endpoint === undefined) {
    return undefined;
  }
  if (isLocalEndpoint(declaration.endpoint)) {
    return undefined;
  }
  return `declared ${LOCAL_ENDPOINT_RULE}`;
}

/** The endpoint a start request carries: the declared one for a harness that takes one, and none otherwise. */
export function endpointToSpawn(
  declaration: StoredDeclaration,
  harness: DeclaredHarness | undefined,
): string | undefined {
  if (harness === undefined || !takesEndpoint(harness)) {
    return undefined;
  }
  return declaration.endpoint;
}
