import {
  advanceMonitors as programAdvanceMonitors,
  initialMonitors as programInitialMonitors,
  isCertified as programIsCertified,
  toTransitions as programToTransitions,
  uncertifiedMonitors as programUncertifiedMonitors,
} from "@seatd/program/monitor";

const advanceMonitors: typeof programAdvanceMonitors = programAdvanceMonitors;
const initialMonitors: typeof programInitialMonitors = programInitialMonitors;
const isCertified: typeof programIsCertified = programIsCertified;
const toTransitions: typeof programToTransitions = programToTransitions;
const uncertifiedMonitors: typeof programUncertifiedMonitors = programUncertifiedMonitors;

export { advanceMonitors, initialMonitors, isCertified, toTransitions, uncertifiedMonitors };
