import {
  authorContract as programAuthorContract,
  governed as programGoverned,
  policyFor as programPolicyFor,
  routeAction as programRouteAction,
  routesFor as programRoutesFor,
} from "@seatd/program/authority";

const authorContract: typeof programAuthorContract = programAuthorContract;
const governed: typeof programGoverned = programGoverned;
const policyFor: typeof programPolicyFor = programPolicyFor;
const routeAction: typeof programRouteAction = programRouteAction;
const routesFor: typeof programRoutesFor = programRoutesFor;

export { authorContract, governed, policyFor, routeAction, routesFor };
