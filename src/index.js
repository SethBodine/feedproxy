// RSS cleaner proxy.
//
//   GET https://<your-worker>/p=https://example.com/feed.xml
//
// Fetches the feed, removes anything that is not valid RSS/Atom (see sanitise.js)
// and returns it. Nothing else is changed.

import { decodeBody } from './encoding.js';
import { FeedError, sanitiseFeed } from './sanitise.js';

const MAX_BYTES = 10 * 1024 * 1024; // refuse upstream bodies larger than this
const TIMEOUT_MS = 25_000;
const MAX_REDIRECTS = 5;
const CACHE_SECONDS = 300;
const BUILD = '2026-12-11-strict1';
// Part of every ETag we hand out. Bump it whenever the sanitiser's output changes, so readers revalidate.
const OUTPUT_VERSION = 'v2'; // shown in upstream error messages so you can tell which version is deployed

// Sites with bot filters disagree about what they accept. cybersecuritynews.com, for example, answers
// 520 to "Mozilla/5.0 (compatible; ...)" and Chrome-style User-Agents but serves plain ones such as
// "RSSProxy/1.0" or "curl/x" (tested), while other sites block non-browser clients. So the first attempt
// identifies itself plainly, and if the site answers 403/406/520-530 we retry once looking like a
// browser. Override the first User-Agent with the UPSTREAM_USER_AGENT variable.
const DEFAULT_UA = 'RSSProxy/1.0';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const shouldRetry = (status) => status === 403 || status === 406 || (status >= 520 && status <= 530);

const CONTENT_TYPES = {
  rss: 'application/rss+xml; charset=utf-8',
  rdf: 'application/rss+xml; charset=utf-8',
  atom: 'application/atom+xml; charset=utf-8',
  other: 'application/xml; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return plain(err.status, err.message);
      if (err instanceof FeedError) return plain(422, err.message);
      console.error(err);
      return plain(500, 'Internal error');
    }
  },
};

async function handle(request, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return plain(405, 'Method not allowed', { Allow: 'GET, HEAD' });
  }

  const self = new URL(request.url);
  const rest = request.url.slice(self.origin.length); // keeps the target's own ?query intact
  if (!rest.startsWith('/p=') || rest.length === 3) {
    return plain(400, 'Usage: /p=<full feed URL>, e.g. /p=https://example.com/feed.xml');
  }

  const target = parseTarget(rest.slice(3), self.hostname);

  const cache = globalThis.caches?.default;
  if (cache && request.method === 'GET') {
    const hit = await cache.match(request);
    if (hit) return conditional(request, hit);
  }

  const clientTags = reflectedTags(request.headers.get('If-None-Match'));
  const { res: upstream, retried, trail } = await fetchUpstream(
    target,
    self.hostname,
    env,
    clientTags.map((t) => t.upstream),
  );

  // The origin confirmed the reader's copy is current: answer 304 without downloading or parsing anything.
  if (upstream.status === 304 && clientTags.length) {
    const originEtag = upstream.headers.get('etag');
    const headers = {
      ETag: originEtag ? reflectTag(originEtag) : clientTags[0].client,
      'Cache-Control': `public, max-age=${CACHE_SECONDS}`,
    };
    const lm = pickLastModified(upstream.headers.get('last-modified'), null);
    if (lm) headers['Last-Modified'] = lm;
    return new Response(null, { status: 304, headers });
  }

  if (!upstream.ok) {
    throw new HttpError(
      502,
      `Upstream returned HTTP ${upstream.status}` +
        (retried ? ' (also after retrying with browser-style headers)' : '') +
        `\n${trail.join('\n')}\n(proxy build ${BUILD})`,
    );
  }

  const bytes = await readLimited(upstream, MAX_BYTES);
  const text = decodeBody(bytes, upstream.headers.get('content-type') ?? '');
  const result = sanitiseFeed(text, {
    selfUrl: request.url,
    relaxed: /^(1|true|yes)$/i.test(String(env?.RELAXED ?? '')),
  });

  if (result.removed.length || result.repaired.length || result.warnings.length) {
    console.log(JSON.stringify({ feed: target.href, ...result, xml: undefined }));
  }

  const originEtag = upstream.headers.get('etag');
  const headers = {
    'Content-Type': CONTENT_TYPES[result.kind],
    'Cache-Control': `public, max-age=${CACHE_SECONDS}`,
    'X-Content-Type-Options': 'nosniff',
    ETag: originEtag ? reflectTag(originEtag) : await hashTag(result.xml),
    'X-Feed-Removed': String(result.removed.length),
    'X-Feed-Repaired': String(result.repaired.length),
  };
  const lastModified = pickLastModified(upstream.headers.get('last-modified'), result.newestDate);
  if (lastModified) headers['Last-Modified'] = lastModified;

  const response = new Response(request.method === 'HEAD' ? null : result.xml, { headers });
  if (cache && request.method === 'GET') ctx.waitUntil(cache.put(request, response.clone()));
  return conditional(request, response);
}

// ---------------------------------------------------------------------------

function plain(status, message, extra = {}) {
  return new Response(message + '\n', {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}

function parseTarget(raw, selfHost) {
  if (/^https?%3A/i.test(raw)) {
    try {
      raw = decodeURIComponent(raw); // the target may be passed percent-encoded
    } catch {
      throw new HttpError(400, 'Invalid percent-encoding in feed URL');
    }
  }
  raw = raw.replace(/^(https?):\/(?!\/)/i, '$1://'); // some proxies collapse "//" to "/"

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, 'The feed URL is not a valid absolute URL');
  }
  assertAllowed(url, selfHost);
  return url;
}

function assertAllowed(url, selfHost) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'Only http and https feed URLs are supported');
  }
  if (url.username || url.password) throw new HttpError(400, 'Credentials in the feed URL are not supported');
  const host = url.hostname.toLowerCase();
  if (host === selfHost.toLowerCase()) throw new HttpError(400, 'Refusing to proxy this proxy');
  if (isPrivateHost(host)) throw new HttpError(403, 'That host is not allowed');
}

function isPrivateHost(h) {
  if (h === 'localhost' || /\.(localhost|local|internal|localdomain)$/.test(h)) return true;

  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }

  if (h.startsWith('[')) {
    const v6 = h.slice(1, -1);
    return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith('::ffff:');
  }
  return false;
}

async function fetchUpstream(start, selfHost, env, validators = []) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const feedAccept = 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8';
  // Cache successful responses only. A bare cacheTtl would also cache error pages.
  const cf = { cacheEverything: true, cacheTtlByStatus: { '200-299': CACHE_SECONDS, '300-599': -1 } };
  const plain = (source, ua) => ({
    label: `${source}, User-Agent ${JSON.stringify(ua)}`, // JSON quoting makes stray spaces/quotes visible
    headers: { 'User-Agent': ua, Accept: feedAccept },
    cf,
  });

  // Dashboard values often arrive with surrounding spaces or quote marks; strip them.
  const custom = String(env?.UPSTREAM_USER_AGENT ?? '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();

  const profiles = [];
  if (custom && custom !== DEFAULT_UA) profiles.push(plain('UPSTREAM_USER_AGENT variable', custom));
  profiles.push(plain('built-in default', DEFAULT_UA)); // so a bad variable cannot break feeds
  profiles.push({
    label: 'browser-style headers',
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
    },
    cf: {},
  });

  if (validators.length) for (const p of profiles) p.headers['If-None-Match'] = validators.join(', ');

  const trail = [];
  let res;
  for (let attempt = 0; attempt < profiles.length; attempt++) {
    const hops = [];
    try {
      res = await fetchFollowingRedirects(start, selfHost, profiles[attempt], signal, hops);
    } finally {
      trail.push(`attempt ${attempt + 1} (${profiles[attempt].label}): ${hops.join(' ; ') || 'no response'}`);
    }
    if (!shouldRetry(res.status)) return { res, retried: attempt > 0, trail };
    if (attempt < profiles.length - 1) res.body?.cancel();
  }
  return { res, retried: true, trail };
}

async function fetchFollowingRedirects(start, selfHost, profile, signal, hops) {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetch(url.href, {
        redirect: 'manual', // every hop is re-validated
        signal,
        headers: profile.headers,
        cf: profile.cf,
      });
    } catch (err) {
      hops.push(`${url.href} -> ${err?.name === 'TimeoutError' ? 'timeout' : 'network error'}`);
      throw new HttpError(502, err?.name === 'TimeoutError' ? 'Upstream timed out' : 'Could not reach the upstream feed');
    }
    hops.push(`${url.href} -> ${res.status}`);

    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      res.body?.cancel();
      try {
        url = new URL(location, url);
      } catch {
        throw new HttpError(502, 'Upstream sent an invalid redirect');
      }
      assertAllowed(url, selfHost);
      continue;
    }
    return res;
  }
  throw new HttpError(502, 'Too many redirects');
}

async function readLimited(res, max) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) throw new HttpError(413, 'The upstream feed is too large');
  if (!res.body) return new Uint8Array(0);

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        reader.cancel();
        throw new HttpError(413, 'The upstream feed is too large');
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, 'Failed while reading the upstream feed');
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// ETag / Last-Modified
//
// The origin's validators are reflected, so a reader's If-None-Match can be forwarded to the origin.
// An origin ETag E becomes the weak tag W/"up-E-<OUTPUT_VERSION>" (weak: our bytes are the *cleaned*
// feed, not the origin's). Without an origin ETag we hash the cleaned output instead.
// ---------------------------------------------------------------------------

const stripTag = (t) => t.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
const reflectTag = (originEtag) => `W/"up-${stripTag(originEtag)}-${OUTPUT_VERSION}"`;

/** Tags in a reader's If-None-Match that we issued from an origin ETag (current version only). */
function reflectedTags(header) {
  if (!header) return [];
  const suffix = `-${OUTPUT_VERSION}"`;
  return header
    .split(',')
    .map((t) => t.trim())
    .filter((t) => /^(?:W\/)?"up-/.test(t) && t.endsWith(suffix))
    .map((client) => ({
      client,
      upstream: `"${client.replace(/^W\//, '').slice(4, -suffix.length)}"`,
    }));
}

async function hashTag(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `"${hex}"`;
}

/** Origin's Last-Modified, else the newest date inside the feed. Dates in the future are ignored. */
function pickLastModified(originHeader, newest) {
  const now = Date.now();
  for (const t of [originHeader ? Date.parse(originHeader) : NaN, newest ? newest.getTime() : NaN]) {
    if (Number.isFinite(t) && t > 0 && t <= now) return new Date(t).toUTCString();
  }
  return null;
}

const sameTag = (a, b) => stripTag(a) === stripTag(b); // weak comparison, as GET requires

/** Turns a 200 into a 304 when the reader's validators show it already has this version. */
function conditional(request, response) {
  if (response.status !== 200) return response;
  const etag = response.headers.get('ETag');
  const lastModified = response.headers.get('Last-Modified');
  const inm = request.headers.get('If-None-Match');

  let fresh = false;
  if (inm !== null) {
    // If-None-Match takes precedence over If-Modified-Since (RFC 9110 section 13.1.3)
    fresh = etag !== null && (inm.trim() === '*' || inm.split(',').some((t) => sameTag(t, etag)));
  } else {
    const since = Date.parse(request.headers.get('If-Modified-Since') ?? '');
    const modified = lastModified ? Date.parse(lastModified) : NaN;
    fresh = Number.isFinite(since) && Number.isFinite(modified) && modified <= since;
  }
  if (!fresh) return response;

  const headers = { 'Cache-Control': response.headers.get('Cache-Control') ?? '' };
  if (etag) headers.ETag = etag;
  if (lastModified) headers['Last-Modified'] = lastModified;
  return new Response(null, { status: 304, headers });
}
