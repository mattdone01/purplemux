'use strict';

// Rule 5 (G1): an item for the owner is an act (--act KIND --proof TEXT) or a question (--record PATH), with --party
// NAME when it concerns an outside party. The server's owner gate checks it; this only builds the draft's ownerItem.
// A sibling module of cli.js, so the remote kit ships it beside cli.js (story 36).

const OWNER_ACT_KINDS = ['sign-in', 'credential', 'press', 'send-to-party', 'money-release', 'irreversible'];

/** `{ ownerItem }` (null when no flag is given) or `{ error }`, from the flag values (undefined/null when absent). */
const ownerItemOf = ({ act, proof, record, party }) => {
  if (!act && !proof && !record && !party) return { ownerItem: null };
  if (act && record) return { error: 'an owner item is an act (--act KIND --proof TEXT) or a question (--record PATH), not both' };
  if (act || proof) {
    if (!act || !proof) return { error: 'an act needs both --act KIND and --proof TEXT' };
    if (!OWNER_ACT_KINDS.includes(act)) return { error: `--act must be one of ${OWNER_ACT_KINDS.join(', ')}, got ${JSON.stringify(act)}` };
    return { ownerItem: { kind: 'act', act, proof, ...(party ? { party } : {}) } };
  }
  if (!record) return { error: '--party names the outside party of an act or a question: add --act KIND --proof TEXT, or --record PATH' };
  return { ownerItem: { kind: 'question', record, ...(party ? { party } : {}) } };
};

module.exports = { OWNER_ACT_KINDS, ownerItemOf };
