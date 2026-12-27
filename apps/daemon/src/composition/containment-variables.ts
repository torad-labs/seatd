import { SCOPE_VARIABLES } from "@seatd/host/scope-variables";
import { SYSTEMD_SCOPE_VARIABLES } from "#adapters/systemd/seat-scopes.adapter.ts";

/**
 * Every variable a containment this build holds may set on a seat's program (.dev/plans/macos-support, milestone 04).
 * A harness profile's endpoint under one of them would not reach a contained seat on some host, so none may carry
 * one, whichever host reads the profile. Every containment compiles into every build, so the list is the build's.
 */
export const CONTAINMENT_VARIABLES: readonly string[] = [...SYSTEMD_SCOPE_VARIABLES, ...SCOPE_VARIABLES];
