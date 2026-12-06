// What each cell status means: a `final` record is kept on resume (anything
// else is tried again), and only a `scored` one counts toward a model's score.
// `retried` is a local cell with more than one request, a salvaged cell
// included; it is final and never scored.
// `substituted` is a local cell another model answered (the served id differs
// from the requested one); it is tried again on resume.
export const STATUS = Object.freeze({
  identical: { final: true, scored: true },
  diverged: { final: true },
  retried: { final: true },
  substituted: {},
  failed: {},
  skipped: {},
  unfit: {},
});

export const isFinal = (status) => Object.hasOwn(STATUS, status) && STATUS[status].final === true;
export const isScored = (status) => Object.hasOwn(STATUS, status) && STATUS[status].scored === true;
