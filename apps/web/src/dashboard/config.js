// Chain and contract addresses compiled into the app at build time (scripts/build-dashboard.ts), never sent by the
// server: the operation check compares every call against these.
/* global ZELTO_CONFIG */
export const CONFIG = ZELTO_CONFIG;
