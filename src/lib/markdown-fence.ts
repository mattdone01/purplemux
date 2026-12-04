/** A fence longer than any backtick run in the text: a fenced block then quotes verbatim whatever the text holds. */
export const fenceFor = (text: string): string => '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
