// ---------------------------------------------------------------------------
// Conduit protocol message
// ---------------------------------------------------------------------------
//
// This module deliberately imports NOTHING.
//
// `Protocol` is the single message shape carried by every conduit
// implementation and - once recorded - the element type of a session turn's
// `messages` history. It used to be declared in `src/core/conduit.ts`, which
// forced `session.ts` to import from the conduit just to name the type. That
// was a cycle, because the conduit in turn imports the session types in order
// to record into them. Declaring the type here breaks it: both sides now
// depend on this leaf module instead of on each other.

/** One message handed to a conduit, and later recorded into a session turn. */
export interface Protocol {
  id: string;
  message: string;
  content: string;
  format: string; // text, hyperlink, path, md, py, java, ...
  signal: string;
  misc: Record<string, string>;
}
