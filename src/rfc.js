// Validators for the RFC-defined value types used inside RSS and Atom feeds.

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysIn = (y, m0) => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m0];

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

// RFC 822 / RFC 2822 / RFC 5322 date-time (what RSS 2.0 uses for pubDate etc.)
const RFC822 =
  /^(?:([A-Za-z]{3}),\s*)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}|\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(?:([+-])(\d{2})(\d{2})|(UT|GMT|[ECMP][SD]T|[A-IK-Z]))(?:\s*\([^()]*\))?$/i;

export function isRfc822Date(s) {
  const m = RFC822.exec(s);
  if (!m) return false;
  const month = MONTHS.indexOf(m[3].toLowerCase());
  if (month < 0) return false;

  let year = Number(m[4]);
  if (m[4].length === 2) year += year < 50 ? 2000 : 1900; // RFC 5322 §4.3
  const day = Number(m[2]);
  if (day < 1 || day > daysIn(year, month)) return false;
  if (Number(m[5]) > 23 || Number(m[6]) > 59) return false;
  if (m[7] !== undefined && Number(m[7]) > 60) return false;
  if (m[10] !== undefined && Number(m[10]) > 59) return false;

  if (m[1] !== undefined) {
    // RFC 5322 §3.3: the day of week, if present, MUST match the date.
    const dow = DAYS.indexOf(m[1].toLowerCase());
    if (dow < 0) return false;
    const t = new Date(0);
    t.setUTCFullYear(year, month, day);
    if (t.getUTCDay() !== dow) return false;
  }
  return true;
}

// RFC 3339 date-time (what Atom uses). RFC 4287 §3.3 requires upper-case "T" and "Z".
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export function isRfc3339Date(s) {
  const m = RFC3339.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo - 1)) return false;
  if (h > 23 || mi > 59 || se > 60) return false;
  if (m[7] !== undefined && (Number(m[8]) > 23 || Number(m[9]) > 59)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// URIs (RFC 3986) and IRIs (RFC 3987)
// ---------------------------------------------------------------------------

const URI_CHARS = "A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%";
const URI_RE = new RegExp(`^[A-Za-z][A-Za-z0-9+.\\-]*:[${URI_CHARS}]*$`);
const URI_DISALLOWED = new RegExp(`[^${URI_CHARS}]`, 'gu');
const BAD_PCT = /%(?![0-9A-Fa-f]{2})/;

export function isUri(s) {
  if (!URI_RE.test(s) || BAD_PCT.test(s)) return false;
  const scheme = s.slice(0, s.indexOf(':')).toLowerCase();
  if ((scheme === 'http' || scheme === 'https') && !/^[a-z]+:\/\/[^/?#]+/i.test(s)) return false;
  return true;
}

/**
 * Returns a valid absolute URI, or null if the value cannot be made into one.
 * Spaces, non-ASCII characters and stray "%" are percent-encoded, which is the
 * RFC 3986 way of representing them; anything else invalid (e.g. a relative
 * URL with no scheme) returns null.
 */
export function repairUri(input) {
  const s = String(input).trim();
  if (isUri(s)) return s;
  const fixed = s
    .replace(/%(?![0-9A-Fa-f]{2})/g, '%25')
    .replace(URI_DISALLOWED, (ch) => encodeURIComponent(ch));
  return isUri(fixed) ? fixed : null;
}

const IRI_BAD = /[\x00-\x20<>"{}|\\^`\x7F-\x9F]/;
export const isIriRef = (s) => s !== '' && !IRI_BAD.test(s) && !BAD_PCT.test(s);
export const isIri = (s) => /^[A-Za-z][A-Za-z0-9+.\-]*:/.test(s) && isIriRef(s);

// ---------------------------------------------------------------------------
// Email addresses (RFC 5322 addr-spec), MIME types (RFC 6838), languages (RFC 5646)
// ---------------------------------------------------------------------------

const ATEXT = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const ADDR_SPEC = new RegExp(`^${ATEXT}(?:\\.${ATEXT})*@(?:${LABEL}\\.)*${LABEL}$`);

export const isAddrSpec = (s) => ADDR_SPEC.test(s);

/** "a@b.com", "a@b.com (Name)" (RSS convention) or "Name <a@b.com>" */
export function isMailbox(s) {
  let m = /^[^<>]*<([^<>\s]+)>$/.exec(s);
  if (m) return isAddrSpec(m[1]);
  m = /^(\S+?)(?:\s*\([^()]*\))?$/.exec(s);
  return m !== null && isAddrSpec(m[1]);
}

const MIME_TOKEN = "[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}";
const MIME = new RegExp(
  `^${MIME_TOKEN}/${MIME_TOKEN}(?:\\s*;\\s*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[^"]*"))*$`,
);
export const isMime = (s) => MIME.test(s);

export const isLangTag = (s) => /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(s);
