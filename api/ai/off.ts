// Marks the "AI is turned off" refusal, so the page can tell it from any other precondition that
// failed (a pinboard, a read-only server) and read the switch again (auth.me): see errorFormatter.
export class AiOffCause extends Error {
  constructor() {
    super("AI is turned off");
    this.name = "AiOffCause";
  }
}
