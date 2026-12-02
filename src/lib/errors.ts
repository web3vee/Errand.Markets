/**
 * An expected failure of a business rule (as opposed to a bug or an outage). `code` is stable and
 * machine-readable: the UI maps it to a translated message and never shows it raw. `detail` carries
 * values the message needs (e.g. a minimum price). Each module subclasses this so callers can
 * catch exactly the failures of the use case they called.
 */
export class DomainError<Code extends string = string> extends Error {
  constructor(public readonly code: Code, public readonly detail?: Record<string, unknown>) {
    super(code);
  }
}
