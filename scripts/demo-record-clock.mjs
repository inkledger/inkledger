// Preloaded into the recording's server and CLI (scripts/demo-record.mjs) on a weekend: their
// "now" moves back to the Friday, so the demo's day is a working one (hours to log, a gap to fill).
// Only `new Date()` and `Date.now()` move, as in the demo's own clock (src/demo/clock.ts).
const offset = Number(process.env.DEMO_CLOCK_OFFSET_MS || 0);
if (offset) {
  const RealDate = Date;
  class RecordingDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }

    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = RecordingDate;
}
