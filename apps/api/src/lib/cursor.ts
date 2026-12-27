import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from '../env.js';

// Postgres timestamptz::text form (ISO date, space or T, optional fraction,
// numeric offset or Z). Cursor timestamps come only from this format.
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](\d{2})(?::?(\d{2}))?)$/;

/** Reject strings that would make the ::timestamptz cast fail with a 500. */
export function isValidCursorTimestamp(value: string): boolean {
  const match = TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, offH, offM] = match;
  if (offH !== undefined) {
    if (Number(offH) > 15 || Number(offM ?? '0') > 59) return false;
  }
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59)
    return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

const cursorPayloadSchema = z.object({
  // Postgres text form of the row's effective sort key (coalesce(publishedAt,
  // fetchedAt)::text), kept verbatim to preserve microsecond precision.
  t: z.string().refine(isValidCursorTimestamp, 'Invalid cursor timestamp'),
  id: z.uuid(),
});
export type CursorPayload = z.infer<typeof cursorPayloadSchema>;

/** Encode the last row of a page into an opaque base64url cursor. */
export function encodeCursor(sortKey: string, id: string): string {
  const json = JSON.stringify({ t: sortKey, id });
  return Buffer.from(json, 'utf8').toString('base64url');
}

/** Decode a cursor; returns null on any malformed input (never throws). */
export function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = cursorPayloadSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// --- Search mode (SPEC-006) ---------------------------------------------

const searchCursorSchema = z.object({
  r: z.number(), // ts_rank of the last row
  id: z.uuid(), // tiebreak
  n: z.number().int().nonnegative(), // running seen count, for the result cap
});
export type SearchCursorPayload = z.infer<typeof searchCursorSchema>;

function signSearchPayload(payload: string): string {
  return createHmac('sha256', env.SESSION_SECRET)
    .update(`search-cursor:${payload}`)
    .digest('base64url');
}

function hasValidSearchSignature(payload: string, signature: string): boolean {
  const expected = Buffer.from(signSearchPayload(payload), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Encode a relevance-ordered page boundary (rank, id, running seen count). The
 * payload is HMAC-signed so a client cannot lower the seen count and bypass the
 * search result cap.
 */
export function encodeSearchCursor(rank: number, id: string, seen: number): string {
  const payload = Buffer.from(JSON.stringify({ r: rank, id, n: seen }), 'utf8').toString(
    'base64url',
  );
  return `${payload}.${signSearchPayload(payload)}`;
}

/**
 * Decode a search cursor; null on any malformed or unsigned input. A
 * chronological cursor ({ t, id }) fails this, and a search cursor fails
 * decodeCursor, so the route can reject a mode-mismatched cursor as a 400.
 */
export function decodeSearchCursor(cursor: string): SearchCursorPayload | null {
  try {
    const dot = cursor.indexOf('.');
    if (dot <= 0 || dot !== cursor.lastIndexOf('.')) return null;
    const payload = cursor.slice(0, dot);
    const signature = cursor.slice(dot + 1);
    if (!hasValidSearchSignature(payload, signature)) return null;
    const json = Buffer.from(payload, 'base64url').toString('utf8');
    const parsed = searchCursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
