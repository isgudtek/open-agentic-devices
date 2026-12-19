/**
 * device-hub-logic.js: thin re-export of the shared buyer-side rules for the lease hub.
 * Pure functions from ./shared/device-logic.js (the build copies shared/ into this site).
 */
export {
  enforceBuyerPolicy,
  rankQuotes,
  quoteBadges,
  normalizeRfq,
  intakeDeterministic,
  discoveryDeterministic,
  normalizeShortlist,
  plannerDeterministic,
  hoursBetween,
  MAX_ROUNDS,
  CAPABILITIES,
} from "./shared/device-logic.js?v=da7325ed35";
