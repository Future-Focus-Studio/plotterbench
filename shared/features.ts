// Feature flags.
//
// One source of truth for both sides: the server guards its routes with the same
// constant the UI hides its controls with, so a disabled feature cannot be
// reached by either a button or a fetch.
//
// A flag here means "the code is finished enough to keep, not finished enough to
// ship". Turning one on is a one-line change and needs no other edit.

export const FEATURES = {
  /**
   * Plotfiles: saving the current SVG and settings as a named project, and
   * listing, loading, renaming, duplicating, or deleting saved ones.
   *
   * OFF for the 0.2.0 release. The store, the format, and the REST layer all
   * work, but the feature as a whole is unfinished: there is no export/import,
   * and a saved project cannot be moved between machines. Shipping half of it
   * would set an expectation the next release has to walk back.
   *
   * This does NOT gate the server-side active plot. That is internal plumbing
   * which the plot lifecycle and resume-from-pin both depend on, and it has no
   * user-facing surface of its own.
   */
  plotfiles: false,
} as const;
