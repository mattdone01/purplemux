// later_diff_blob_ids: the grammar of a blob id as a diff names it (`git diff --full-index`). One owner for the client
// (parse-git-diff reads the ids of the index line) and the server (layout/file-content takes them as input). It has no
// runtime import: it runs on both sides.

/** A full object id as git prints it: lower-case hex, 40 digits (SHA-1) or 64 (SHA-256). */
export const FULL_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The id git prints for a side that does not exist (an added or a deleted file): all zeros, at either length. */
export const isZeroId = (id: string): boolean => FULL_ID_RE.test(id) && /^0+$/.test(id);

/** The id when it names a blob a diff can name: full hex, not all zeros. Anything else is null. */
export const blobIdOf = (id: string): string | null => (FULL_ID_RE.test(id) && !isZeroId(id) ? id : null);

/** The id length of the repo's object format (`git rev-parse --show-object-format`), or null for a format this code does not know. */
export const idLengthOf = (format: string): number | null => (format === 'sha1' ? 40 : format === 'sha256' ? 64 : null);
