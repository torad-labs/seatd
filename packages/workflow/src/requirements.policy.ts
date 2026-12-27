import {
  certify as programCertify,
  choose as programChoose,
  eligible as programEligible,
  evidence as programEvidence,
  named as programNamed,
  ordered as programOrdered,
} from "@seatd/program/requirements";

const certify: typeof programCertify = programCertify;
const choose: typeof programChoose = programChoose;
const eligible: typeof programEligible = programEligible;
const evidence: typeof programEvidence = programEvidence;
const named: typeof programNamed = programNamed;
const ordered: typeof programOrdered = programOrdered;

export { certify, choose, eligible, evidence, named, ordered };
