import { createHash } from 'node:crypto';

export type EolStyle = 'lf' | 'crlf';

/** Git's own heuristic: a NUL byte in the first 8000 bytes means binary. */
export function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/** Content with every CR removed, so CRLF and LF copies of a file compare equal. */
export function stripCR(buf: Buffer): Buffer {
  return Buffer.from(buf.filter((byte) => byte !== 0x0d));
}

/** Hash of the content ignoring line endings (binary files are hashed as-is). */
export function normHash(buf: Buffer): string {
  return createHash('sha1')
    .update(isBinary(buf) ? buf : stripCR(buf))
    .digest('hex');
}

/** True when two files are the same apart from line endings. */
export function sameIgnoringEol(a: Buffer, b: Buffer): boolean {
  return normHash(a) === normHash(b);
}

/** The line-ending style a file mostly uses; null when it has no line breaks. */
export function detectEol(buf: Buffer): EolStyle | null {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0x0a) continue;
    if (i > 0 && buf[i - 1] === 0x0d) crlf++;
    else lf++;
  }
  if (crlf === 0 && lf === 0) return null;
  return crlf > lf ? 'crlf' : 'lf';
}

/**
 * Rewrite a text file's line endings to `style`. Binary files are returned unchanged,
 * so the bytes published are exactly the committed bytes.
 */
export function applyEol(buf: Buffer, style: EolStyle): Buffer {
  if (isBinary(buf)) return buf;
  const lf = stripCrBeforeLf(buf);
  if (style === 'lf') return lf;
  const out: number[] = [];
  for (const byte of lf) {
    if (byte === 0x0a) out.push(0x0d);
    out.push(byte);
  }
  return Buffer.from(out);
}

/** CRLF -> LF only (a lone CR that is not part of a line break is kept). */
function stripCrBeforeLf(buf: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) continue;
    out.push(buf[i] as number);
  }
  return Buffer.from(out);
}
