import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitiseFeed, FeedError } from '../src/sanitise.js';
import { isRfc822Date, isRfc3339Date, repairUri } from '../src/rfc.js';
import worker from '../src/index.js';

const rss = (items, channelExtra = '') =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><link>https://e.com/</link>` +
  `<description>D</description>${channelExtra}${items}</rss>`.replace('</rss>', '</channel></rss>');

test('valid feed passes through untouched', () => {
  const r = sanitiseFeed(
    rss('<item><title>A</title><link>https://e.com/a</link><pubDate>Tue, 10 Nov 2026 09:00:00 GMT</pubDate></item>'),
  );
  assert.equal(r.removed.length, 0);
  assert.equal(r.repaired.length, 0);
  assert.match(r.xml, /<title>A<\/title>/);
  assert.match(r.xml, /Tue, 10 Nov 2026 09:00:00 GMT/);
});

test('bare ampersands, HTML entities and control chars are fixed', () => {
  const r = sanitiseFeed(
    rss('<item><title>Tom & Jerry&nbsp;&copy; \u0001ok</title><link>https://e.com/?a=1&b=2</link></item>'),
  );
  assert.match(r.xml, /Tom &amp; Jerry\u00a0\u00a9 ok/);
  assert.match(r.xml, /https:\/\/e\.com\/\?a=1&amp;b=2/);
});

test('invalid pubDate is removed, item is kept', () => {
  const r = sanitiseFeed(rss('<item><title>A</title><pubDate>2026-11-10</pubDate></item>'));
  assert.match(r.xml, /<title>A<\/title>/);
  assert.doesNotMatch(r.xml, /pubDate/);
  assert.equal(r.removed.length, 1);
});

test('one bad item is dropped, neighbours survive', () => {
  const r = sanitiseFeed(rss('<item><link>https://e.com/x</link></item><item><title>Good</title></item>'));
  assert.doesNotMatch(r.xml, /e\.com\/x/);
  assert.match(r.xml, /Good/);
});

test('unescaped HTML inside description becomes escaped text', () => {
  const r = sanitiseFeed(rss('<item><title>A</title><description><p>Hi <br> there</p></description></item>'));
  assert.match(r.xml, /<description>&lt;p&gt;Hi &lt;br&gt; there&lt;\/p&gt;<\/description>/);
});

test('CDATA is preserved', () => {
  const r = sanitiseFeed(rss('<item><title>A</title><description><![CDATA[<b>x</b>]]></description></item>'));
  assert.match(r.xml, /<description><!\[CDATA\[<b>x<\/b>\]\]><\/description>/);
});

test('unclosed tags and stray end tags are repaired', () => {
  const r = sanitiseFeed(rss('<item><title>A</title></bogus><link>https://e.com/a<guid>g</item>'));
  assert.match(r.xml, /<guid>g<\/guid>/);
});

test('undeclared well-known namespace is declared, unknown one is removed', () => {
  const r = sanitiseFeed(
    rss('<item><title>A</title><content:encoded>x</content:encoded><zzz:thing>y</zzz:thing></item>'),
  );
  assert.match(r.xml, /xmlns:content="http:\/\/purl\.org\/rss\/1\.0\/modules\/content\/"/);
  assert.doesNotMatch(r.xml, /zzz/);
});

test('enclosure: missing length repaired, missing url removed', () => {
  const r = sanitiseFeed(
    rss(
      '<item><title>A</title><enclosure url="https://e.com/a.mp3" type="audio/mpeg"/></item>' +
        '<item><title>B</title><enclosure type="audio/mpeg" length="5"/></item>',
    ),
  );
  assert.match(r.xml, /<enclosure url="https:\/\/e\.com\/a\.mp3" type="audio\/mpeg" length="0"\/>/);
  assert.equal((r.xml.match(/<enclosure/g) || []).length, 1);
});

test('relative link is removed, URL with space is percent-encoded', () => {
  const r = sanitiseFeed(
    rss('<item><title>A</title><link>/relative</link></item><item><title>B</title><link>https://e.com/a b</link></item>'),
  );
  assert.doesNotMatch(r.xml, />\/relative</);
  assert.match(r.xml, /https:\/\/e\.com\/a%20b/);
});

test('DOCTYPE is stripped', () => {
  const r = sanitiseFeed(
    '<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x "boom">]><rss version="2.0"><channel><title>T</title>' +
      '<item><title>&x;</title></item></channel></rss>',
  );
  assert.doesNotMatch(r.xml, /DOCTYPE|ENTITY|boom/);
});

test('Atom: invalid entry dropped, lowercase t date rejected', () => {
  const atom =
    '<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:x</id><title>T</title><updated>2026-01-01T00:00:00Z</updated>' +
    '<entry><id>urn:1</id><title>Ok</title><updated>2026-01-01T00:00:00Z</updated></entry>' +
    '<entry><title>No id</title><updated>2026-01-01T00:00:00Z</updated></entry>' +
    '<entry><id>urn:3</id><title>Bad date</title><updated>2026-01-01t00:00:00z</updated></entry></feed>';
  const r = sanitiseFeed(atom);
  assert.equal(r.kind, 'atom');
  assert.match(r.xml, />Ok</);
  assert.doesNotMatch(r.xml, /No id|Bad date/);
});

test('non-feed input is rejected', () => {
  assert.throws(() => sanitiseFeed('<html><body>hi</body></html>'), FeedError);
  assert.throws(() => sanitiseFeed('just text'), FeedError);
});

test('RFC 822 / 3339 / URI validators', () => {
  assert.ok(isRfc822Date('Tue, 10 Nov 2026 09:00:00 GMT'));
  assert.ok(isRfc822Date('10 Nov 26 09:00 +0100'));
  assert.ok(!isRfc822Date('Mon, 10 Nov 2026 09:00:00 GMT')); // wrong weekday
  assert.ok(!isRfc822Date('Tue, 31 Nov 2026 09:00:00 GMT')); // no 31 Nov
  assert.ok(!isRfc822Date('2026-11-10T09:00:00Z'));
  assert.ok(isRfc3339Date('2026-11-10T09:00:00.5+13:00'));
  assert.ok(!isRfc3339Date('2026-11-10 09:00:00Z'));
  assert.equal(repairUri('https://e.com/é'), 'https://e.com/%C3%A9');
  assert.equal(repairUri('example.com/feed'), null);
});

// --- Worker-level -----------------------------------------------------------

const call = (path, upstream) => {
  globalThis.fetch = async () => upstream;
  return worker.fetch(new Request('https://rssproxy.dev' + path), {}, { waitUntil() {} });
};

test('worker: proxies and cleans', async () => {
  const res = await call(
    '/p=https://example.com/feed.xml?x=1',
    new Response(rss('<item><title>A & B</title></item>'), { headers: { 'content-type': 'text/xml' } }),
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /rss\+xml/);
  assert.match(await res.text(), /A &amp; B/);
});

test('worker: rejects bad targets', async () => {
  assert.equal((await call('/', new Response(''))).status, 400);
  assert.equal((await call('/p=notaurl', new Response(''))).status, 400);
  assert.equal((await call('/p=ftp://e.com/x', new Response(''))).status, 400);
  assert.equal((await call('/p=http://127.0.0.1/x', new Response(''))).status, 403);
  assert.equal((await call('/p=https://rssproxy.dev/p=https://e.com', new Response(''))).status, 400);
});

test('worker: upstream errors map to 502 / 422', async () => {
  assert.equal((await call('/p=https://e.com/f', new Response('no', { status: 404 }))).status, 502);
  assert.equal((await call('/p=https://e.com/f', new Response('<html/>'))).status, 422);
});

test('unclosed <item> does not swallow the next one (items stay siblings and get validated)', () => {
  const r = sanitiseFeed(
    rss('<item><title>A<item><title>B</title><guid isPermaLink="maybe">g</guid></item>'),
  );
  assert.equal((r.xml.match(/<item>/g) || []).length, 2);
  assert.doesNotMatch(r.xml, /isPermaLink/);
});

// --- Real-world fixture: WordPress feed (cybersecuritynews.com) ---------------
import { readFileSync } from 'node:fs';

test('WordPress feed (CDATA, extension namespaces, <site>/<post-id>) passes through with no removals', () => {
  const src = readFileSync(new URL('./fixtures/cybersecuritynews-sample.xml', import.meta.url), 'utf8');
  const r = sanitiseFeed(src);
  assert.deepEqual([r.removed, r.repaired, r.warnings], [[], [], []]);
  assert.equal((r.xml.match(/<item>/g) || []).length, 3);
  assert.match(r.xml, /<description><!\[CDATA\[<p>Bunnings has disclosed/);
  assert.match(r.xml, /<content:encoded><!\[CDATA\[/);
  assert.match(r.xml, /xmlns:atom="http:\/\/www\.w3\.org\/2005\/Atom"/);
  assert.match(r.xml, /<site xmlns="com-wordpress:feed-additions:1">192061645<\/site>/);
  assert.match(r.xml, /<media:content url="[^"]+" medium="image"\/>/);
});

// --- Upstream rejects the first request -------------------------------------

const FEED = rss('<item><title>A</title></item>');

test('worker: retries with browser-style headers when the first attempt gets a 520', async () => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(init.headers['User-Agent']);
    return init.headers['User-Agent'].includes('RSSProxy') ? new Response('', { status: 520 }) : new Response(FEED);
  };
  const res = await worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed'), {}, { waitUntil() {} });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 2);
  assert.match(seen[1], /Chrome/);
});

test('worker: UPSTREAM_USER_AGENT overrides the first User-Agent', async () => {
  let ua;
  globalThis.fetch = async (url, init) => { ua = init.headers['User-Agent']; return new Response(FEED); };
  await worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed'), { UPSTREAM_USER_AGENT: 'MyReader/2' }, { waitUntil() {} });
  assert.equal(ua, 'MyReader/2');
});

test('worker: still failing after retry gives a clear 502 and does not retry a plain 404', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('', { status: 520 }); };
  let res = await worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed'), {}, { waitUntil() {} });
  assert.equal(res.status, 502);
  assert.match(await res.text(), /520.*retrying/);
  assert.equal(calls, 2);

  calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('', { status: 404 }); };
  res = await worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed'), {}, { waitUntil() {} });
  assert.equal(calls, 1);
});

test('worker: 502 message lists every attempt and redirect hop, plus the build marker', async () => {
  globalThis.fetch = async (url) =>
    url === 'https://e.com/feed'
      ? new Response('', { status: 301, headers: { location: '/feed/' } })
      : new Response('', { status: 520 });
  const res = await worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed'), {}, { waitUntil() {} });
  const body = await res.text();
  assert.equal(res.status, 502);
  assert.match(body, /attempt 1 \(built-in default, User-Agent "RSSProxy\/1\.0"\): https:\/\/e\.com\/feed -> 301 ; https:\/\/e\.com\/feed\/ -> 520/);
  assert.match(body, /attempt 2 \(browser-style headers\)/);
  assert.match(body, /proxy build /);
});

test('worker: a bad UPSTREAM_USER_AGENT falls back to the built-in default and the error shows what was sent', async () => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(init.headers['User-Agent']);
    return init.headers['User-Agent'] === 'RSSProxy/1.0' ? new Response(FEED) : new Response('', { status: 520 });
  };
  const bad = '  "Mozilla/5.0 (Windows NT 10.0) Chrome/131"  ';
  let res = await worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed'), { UPSTREAM_USER_AGENT: bad }, { waitUntil() {} });
  assert.equal(res.status, 200); // recovered via the built-in default
  assert.deepEqual(seen, ['Mozilla/5.0 (Windows NT 10.0) Chrome/131', 'RSSProxy/1.0']); // quotes/spaces stripped

  globalThis.fetch = async () => new Response('', { status: 520 });
  res = await worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed'), { UPSTREAM_USER_AGENT: 'Foo/1' }, { waitUntil() {} });
  const body = await res.text();
  assert.equal(res.status, 502);
  assert.match(body, /attempt 1 \(UPSTREAM_USER_AGENT variable, User-Agent "Foo\/1"\): https:\/\/e\.com\/feed -> 520/);
  assert.match(body, /attempt 2 \(built-in default, User-Agent "RSSProxy\/1\.0"\)/);
  assert.match(body, /attempt 3 \(browser-style headers\)/);
  assert.match(body, /proxy build /);
});

// --- ETag / Last-Modified / conditional requests ----------------------------

const DATED = rss('<item><title>A</title><pubDate>Tue, 10 Nov 2026 09:00:00 GMT</pubDate></item>');
const ask = (headers = {}, env = {}, ctx = { waitUntil() {} }) =>
  worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed', { headers }), env, ctx);

test('etag: origin ETag and Last-Modified are reflected (ETag is weak and versioned)', async () => {
  globalThis.fetch = async () =>
    new Response(FEED, { headers: { etag: '"abc123"', 'last-modified': 'Mon, 09 Nov 2026 08:00:00 GMT' } });
  const res = await ask();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), 'W/"up-abc123-v1"');
  assert.equal(res.headers.get('last-modified'), 'Mon, 09 Nov 2026 08:00:00 GMT');
});

test('etag: without origin validators, ETag is a hash of the output and Last-Modified is the newest feed date', async () => {
  globalThis.fetch = async () => new Response(DATED);
  const a = await ask();
  assert.match(a.headers.get('etag'), /^"[0-9a-f]{32}"$/);
  assert.equal(a.headers.get('last-modified'), 'Tue, 10 Nov 2026 09:00:00 GMT');
  const b = await ask();
  assert.equal(a.headers.get('etag'), b.headers.get('etag')); // stable

  globalThis.fetch = async () => new Response(rss('<item><title>Changed</title></item>'));
  const c = await ask();
  assert.notEqual(a.headers.get('etag'), c.headers.get('etag'));
  assert.equal(c.headers.get('last-modified'), null); // no dates anywhere: header omitted, not invented
});

test('etag: a Last-Modified in the future is ignored', async () => {
  globalThis.fetch = async () => new Response(FEED, { headers: { 'last-modified': 'Fri, 01 Jan 2100 00:00:00 GMT' } });
  assert.equal((await ask()).headers.get('last-modified'), null);
});

test('304: reader ETag is forwarded to the origin and an origin 304 becomes a 304 with no parsing', async () => {
  let sent;
  globalThis.fetch = async (url, init) => {
    sent = init.headers['If-None-Match'];
    return new Response(null, { status: 304, headers: { etag: '"abc123"' } });
  };
  const res = await ask({ 'If-None-Match': 'W/"up-abc123-v1"' });
  assert.equal(sent, '"abc123"');
  assert.equal(res.status, 304);
  assert.equal(res.headers.get('etag'), 'W/"up-abc123-v1"');
  assert.equal(await res.text(), '');
});

test('304: origin changed -> full 200 with the new ETag', async () => {
  globalThis.fetch = async () => new Response(FEED, { headers: { etag: '"def456"' } });
  const res = await ask({ 'If-None-Match': 'W/"up-abc123-v1"' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), 'W/"up-def456-v1"');
  assert.match(await res.text(), /<item>/);
});

test('304: a tag from an older OUTPUT_VERSION is not forwarded and always refetches', async () => {
  let sent = 'unset';
  globalThis.fetch = async (url, init) => { sent = init.headers['If-None-Match']; return new Response(FEED, { headers: { etag: '"abc123"' } }); };
  const res = await ask({ 'If-None-Match': 'W/"up-abc123-v0"' });
  assert.equal(sent, undefined);
  assert.equal(res.status, 200);
});

test('304: hash ETags are compared locally (weak/strong, lists and *)', async () => {
  globalThis.fetch = async () => new Response(DATED);
  const tag = (await ask()).headers.get('etag');
  for (const inm of [tag, `W/${tag}`, `"nope", ${tag}`, '*']) {
    const res = await ask({ 'If-None-Match': inm });
    assert.equal(res.status, 304, inm);
    assert.equal(res.headers.get('etag'), tag);
  }
  assert.equal((await ask({ 'If-None-Match': '"nope"' })).status, 200);
});

test('304: If-Modified-Since, and If-None-Match takes precedence over it', async () => {
  globalThis.fetch = async () => new Response(DATED);
  const lm = 'Tue, 10 Nov 2026 09:00:00 GMT';
  assert.equal((await ask({ 'If-Modified-Since': lm })).status, 304);
  assert.equal((await ask({ 'If-Modified-Since': 'Wed, 11 Nov 2026 09:00:00 GMT' })).status, 304);
  assert.equal((await ask({ 'If-Modified-Since': 'Mon, 09 Nov 2026 09:00:00 GMT' })).status, 200);
  assert.equal((await ask({ 'If-None-Match': '"nope"', 'If-Modified-Since': lm })).status, 200);
});

test('304: HEAD returns the validators and no body', async () => {
  globalThis.fetch = async () => new Response(DATED);
  const res = await worker.fetch(new Request('https://rssproxy.dev/p=https://e.com/feed', { method: 'HEAD' }), {}, { waitUntil() {} });
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('etag'));
  assert.equal(await res.text(), '');
});

test('304: served from the proxy cache without contacting the origin', async () => {
  const store = new Map();
  const pending = [];
  globalThis.caches = {
    default: {
      match: async (req) => { const e = store.get(req.url); return e && new Response(e.body, { headers: e.headers }); },
      put: async (req, res) => { store.set(req.url, { body: await res.text(), headers: [...res.headers] }); },
    },
  };
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(DATED); };
    const ctx = { waitUntil: (p) => pending.push(p) };
    const first = await ask({}, {}, ctx);
    await Promise.all(pending);
    const tag = first.headers.get('etag');

    const second = await ask({ 'If-None-Match': tag }, {}, ctx);
    assert.equal(second.status, 304);
    assert.equal(calls, 1); // cache hit: origin untouched
    const third = await ask({}, {}, ctx);
    assert.equal(third.status, 200);
    assert.match(await third.text(), /<item>/);
  } finally {
    delete globalThis.caches;
  }
});
