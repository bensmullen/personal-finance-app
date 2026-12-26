/** Build-owned composition point for independently authorized readers.
 * The distributed app currently has no institutional publisher adapters.
 * A host integration registers both its source selector and the underlying
 * domain readers here so baseline and cold evidence workers use the same
 * authority. Do not populate this list from messages, files or user input. */
export const householdSourceRegistrations: readonly (() => void)[] = Object.freeze([]);
