import { ATTEMPT_LEASES_CAPABILITY } from "./attempt-leases.ts";
import { helloCapabilities } from "./capabilities.ts";
import { FLEET_CAPABILITY } from "./fleet.ts";
import { FLEET_CURRENT_CAPABILITY } from "./fleet-current.ts";
import {
  MANAGED_HELD_CAPABILITIES,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
  MANAGED_VERB_CAPABILITIES,
} from "./managed-pipes.ts";
import { WITHDRAW_MESSAGE_CAPABILITY } from "./message-withdrawal.ts";
import { PROCESS_EVENTS_CAPABILITY } from "./process-events.ts";
import { TASK_SIGNALS_CAPABILITY } from "./task-signals.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";

/** The default compiled root, in hello order. Custom roots advertise only the extensions they run. */
export const BUILD_HELLO_CAPABILITIES: readonly string[] = helloCapabilities([
  ...VERB_CAPABILITIES,
  TASK_SIGNALS_CAPABILITY,
  FLEET_CAPABILITY,
  ATTEMPT_LEASES_CAPABILITY,
  ...MANAGED_VERB_CAPABILITIES,
  PROCESS_EVENTS_CAPABILITY,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
  FLEET_CURRENT_CAPABILITY,
  WITHDRAW_MESSAGE_CAPABILITY,
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
  ...MANAGED_HELD_CAPABILITIES,
  "program-control-v1",
]);
