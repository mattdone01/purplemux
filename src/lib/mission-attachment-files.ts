import fs from 'fs';
import path from 'path';
import { serverHome } from '@/lib/homes';

/**
 * Durable Mission Control attachments (ADR-0051 §5): the type check and the file store. The type comes from the
 * extension, never from the client, and the first bytes must agree with it.
 */

export const MISSION_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export const MISSION_ATTACHMENTS_PER_POST = 10;

export type TMissionAttachmentRefusal = 'too-large' | 'empty' | 'type-not-allowed' | 'content-mismatch' | 'name-missing';

/** The words the face shows for each refusal: one owner of the vocabulary. */
export const MISSION_ATTACHMENT_REFUSAL_TEXT: Record<TMissionAttachmentRefusal, string> = {
  'too-large': 'The file is larger than 25 MB.',
  empty: 'The file is empty.',
  'type-not-allowed': 'This file type is not allowed. Use pdf, txt, md, csv, png, jpg, webp, heic or zip.',
  'content-mismatch': 'The file content does not match its extension.',
  'name-missing': 'The file has no name.',
};

export class MissionAttachmentRefusal extends Error {
  constructor(readonly reason: TMissionAttachmentRefusal, readonly status: number) {
    super(MISSION_ATTACHMENT_REFUSAL_TEXT[reason]);
    this.name = 'MissionAttachmentRefusal';
  }
}

type TSniff = (head: Buffer) => boolean;

const startsWith = (bytes: number[]): TSniff => (head) => bytes.every((byte, index) => head[index] === byte);
const isText: TSniff = (head) => !head.includes(0);
const isWebp: TSniff = (head) => head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1']);
const isHeic: TSniff = (head) => head.subarray(4, 8).toString('latin1') === 'ftyp' && HEIC_BRANDS.has(head.subarray(8, 12).toString('latin1'));

interface IAllowedType { mime: string; sniff: TSniff; inline: boolean }

const ALLOWED: Record<string, IAllowedType> = {
  pdf: { mime: 'application/pdf', sniff: startsWith([0x25, 0x50, 0x44, 0x46]), inline: false },
  txt: { mime: 'text/plain; charset=utf-8', sniff: isText, inline: false },
  md: { mime: 'text/markdown; charset=utf-8', sniff: isText, inline: false },
  csv: { mime: 'text/csv; charset=utf-8', sniff: isText, inline: false },
  png: { mime: 'image/png', sniff: startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), inline: true },
  jpg: { mime: 'image/jpeg', sniff: startsWith([0xff, 0xd8, 0xff]), inline: true },
  jpeg: { mime: 'image/jpeg', sniff: startsWith([0xff, 0xd8, 0xff]), inline: true },
  webp: { mime: 'image/webp', sniff: isWebp, inline: true },
  heic: { mime: 'image/heic', sniff: isHeic, inline: false },
  zip: { mime: 'application/zip', sniff: startsWith([0x50, 0x4b]), inline: false },
};

/** The extensions a picker may offer, in one place for the web composer. */
export const MISSION_ATTACHMENT_EXTENSIONS = Object.keys(ALLOWED);

const CONTROL_CHARACTERS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`, 'g');

/** The name without C0, DEL or C1 control characters. */
export const stripControlCharacters = (name: string): string => name.replace(CONTROL_CHARACTERS, '');

const extensionOf = (filename: string): string => path.extname(filename).slice(1).toLowerCase();

/** A name that is safe on disk: path parts, control characters and shell-hostile characters are replaced. */
export const safeAttachmentName = (filename: string): string => {
  const base = path.basename(filename.replace(/\\/g, '/'));
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(-120);
  return cleaned || 'file';
};

export interface ICheckedAttachment {
  filename: string;
  mime: string;
  inline: boolean;
}

/** Check one upload; throws MissionAttachmentRefusal with the reason. */
export const checkMissionAttachment = (rawName: string | undefined, data: Buffer): ICheckedAttachment => {
  // Control characters (a newline, an escape) never reach the stored name: `mission thread` prints it to a terminal.
  const filename = stripControlCharacters(rawName ?? '').trim();
  if (!filename || filename === '.' || filename === '..') throw new MissionAttachmentRefusal('name-missing', 400);
  if (data.length === 0) throw new MissionAttachmentRefusal('empty', 400);
  if (data.length > MISSION_ATTACHMENT_MAX_BYTES) throw new MissionAttachmentRefusal('too-large', 413);
  const type = Object.hasOwn(ALLOWED, extensionOf(filename)) ? ALLOWED[extensionOf(filename)] : undefined;
  if (!type) throw new MissionAttachmentRefusal('type-not-allowed', 400);
  if (!type.sniff(data.subarray(0, 4096))) throw new MissionAttachmentRefusal('content-mismatch', 400);
  return { filename: path.basename(filename.replace(/\\/g, '/')).slice(0, 255), mime: type.mime, inline: type.inline };
};

/** Whether a stored mime is served inline (an image the browser shows); every other type downloads. */
export const isInlineMime = (mime: string): boolean => Object.values(ALLOWED).some((type) => type.inline && type.mime === mime);

export const defaultAttachmentRoot = (): string => path.join(serverHome(), '.purplemux', 'mission-attachments');

const monthDir = (at: number): string => {
  const date = new Date(at);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
};

/**
 * Write the bytes to `<root>/<yyyy-mm>/<id>-<safe name>` and return the absolute path.
 *
 * Next routes import this module, so Turbopack traces its file operations. `root` is an argument, and an argument-built
 * `path.join` took the whole project into `.next/standalone` (`scripts/post-build.js` refused the build, MC-3 rebase on
 * 8f174caf). The files are runtime data under `~/.purplemux`, never project files, so each join carries Next's own
 * `turbopackIgnore` marker, as `next/dist/server/next.js` does for its runtime paths.
 */
export const writeAttachmentFile = (root: string, id: string, filename: string, data: Buffer, at: number): string => {
  const directory = path.join(/* turbopackIgnore: true */ root, monthDir(at));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(/* turbopackIgnore: true */ directory, `${id}-${safeAttachmentName(filename)}`);
  const temporary = `${target}.part`;
  fs.writeFileSync(temporary, data, { mode: 0o600 });
  fs.renameSync(temporary, target);
  return target;
};

/** Remove a stored file; an absent file is not an error. */
export const removeAttachmentFile = (file: string): void => {
  fs.rmSync(file, { force: true });
};
