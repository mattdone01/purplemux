// Fleet config limits (ADR-0019) with no Node import, so client code may import them: the store module reads the
// file system and must stay out of the browser bundle.

/** The longest fleet value, in characters. */
export const FLEET_VALUE_MAX = 256;
