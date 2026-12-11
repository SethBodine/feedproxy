// Validates an RSS 2.0 / Atom 1.0 feed and strips whatever is not valid.
//
// Philosophy: change as little as possible.
//   - An invalid optional element or attribute is removed.
//   - An item/entry that is invalid beyond saving (no title+description in RSS,
//     no id/title/updated in Atom) is removed on its own; the rest of the feed
//     is untouched.
//   - Elements from other namespaces (itunes:, media:, content:, dc: ...) are
//     passed through as they are.
//   - RSS 1.0 (RDF) and other XML dialects are only made well-formed.

import { parseXml, serialize } from './xml.js';
import * as rfc from './rfc.js';
import { sanitiseHtml } from './html.js';
import { VALIDATOR } from './validator-data.js';

export class FeedError extends Error {}

const ATOM_NS = 'http://www.w3.org/2005/Atom';
const CONTENT_NS = 'http://purl.org/rss/1.0/modules/content/';

// Prefixes that are commonly used without being declared. Declaring them on the
// root is the least destructive repair; unknown undeclared prefixes are removed.
const KNOWN_NS = {
  atom: ATOM_NS,
  content: 'http://purl.org/rss/1.0/modules/content/',
  dc: 'http://purl.org/dc/elements/1.1/',
  dcterms: 'http://purl.org/dc/terms/',
  itunes: 'http://www.itunes.com/dtds/podcast-1.0.dtd',
  media: 'http://search.yahoo.com/mrss/',
  wfw: 'http://wellformedweb.org/CommentAPI/',
  slash: 'http://purl.org/rss/1.0/modules/slash/',
  sy: 'http://purl.org/rss/1.0/modules/syndication/',
  georss: 'http://www.georss.org/georss',
  thr: 'http://purl.org/syndication/thread/1.0',
  feedburner: 'http://rssnamespace.org/feedburner/ext/1.0',
  googleplay: 'http://www.google.com/schemas/play-podcasts/1.0',
  podcast: 'https://podcastindex.org/namespace/1.0',
  yt: 'http://www.youtube.com/xml/schemas/2015',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  xhtml: 'http://www.w3.org/1999/xhtml',
};

// Not allowed in XML 1.0 at all (control characters, lone surrogates, U+FFFE/F).
const INVALID_XML_CHARS = /[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

// ---------------------------------------------------------------------------
// Elements whose content is plain text. Markup inside them is kept as escaped text.
// ---------------------------------------------------------------------------

const RSS_TEXT = new Set([
  'title', 'link', 'description', 'guid', 'pubDate', 'author', 'category', 'comments', 'language',
  'copyright', 'managingEditor', 'webMaster', 'lastBuildDate', 'generator', 'docs', 'ttl', 'rating',
  'url', 'width', 'height', 'name', 'hour', 'day',
]);
const ATOM_SIMPLE = new Set(['id', 'updated', 'published', 'name', 'email', 'uri', 'icon', 'logo', 'generator']);
const ATOM_TEXTUAL = new Set(['title', 'subtitle', 'summary', 'rights', 'content']);

function isTextOnly(rootName, name, attrs) {
  if (rootName === 'rss' || /(^|:)RDF$/.test(rootName)) return RSS_TEXT.has(name);
  if (rootName === 'feed') {
    if (ATOM_SIMPLE.has(name)) return true;
    if (ATOM_TEXTUAL.has(name)) {
      const type = (attrs.find((a) => a[0] === 'type')?.[1] ?? '').trim().toLowerCase();
      return type === '' || type === 'text' || type === 'html' || type.startsWith('text/');
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

const kids = (el, name) => el.children.filter((c) => c.t === 'el' && c.name === name);
const kid = (el, name) => el.children.find((c) => c.t === 'el' && c.name === name);
const textOf = (el) =>
  el.children.map((c) => (c.t === 'text' || c.t === 'cdata' ? c.v : c.t === 'el' ? textOf(c) : '')).join('');
const attr = (el, k) => el.attrs.find((a) => a[0] === k)?.[1];
const delAttr = (el, k) => { el.attrs = el.attrs.filter((a) => a[0] !== k); };
const setAttr = (el, k, v) => {
  const a = el.attrs.find((x) => x[0] === k);
  if (a) a[1] = v;
  else el.attrs.push([k, v]);
};

function drop(ctx, parent, child, why) {
  parent.children = parent.children.filter((c) => c !== child);
  ctx.removed.push(`<${child.name}> ${why}`);
}

const V = {
  uri: (s) => rfc.repairUri(s),
  date822: (s) => (rfc.isRfc822Date(s) ? s : null),
  date3339: (s) => (rfc.isRfc3339Date(s) ? s : null),
  mailbox: (s) => (rfc.isMailbox(s) ? s : null),
  addrSpec: (s) => (rfc.isAddrSpec(s) ? s : null),
  lang: (s) => (rfc.isLangTag(s) ? s : null),
  uint: (s) => (/^\d+$/.test(s) ? s : null),
  iri: (s) => (rfc.isIri(s) ? s : null),
  iriRef: (s) => (rfc.isIriRef(s) ? s : null),
  range: (min, max) => (s) => (/^\d+$/.test(s) && +s >= min && +s <= max ? s : null),
};

/** Validate the text of every child called `name`; drop it if invalid, trim/repair if possible. */
function check(ctx, parent, name, fn, label) {
  for (const el of kids(parent, name)) {
    const raw = textOf(el);
    const v = raw.trim();
    const out = fn(v);
    if (out === null) {
      drop(ctx, parent, el, `is not a valid ${label}: "${v.slice(0, 80)}"`);
    } else if (out !== raw) {
      if (out !== v) ctx.repaired.push(`<${name}> ${label} repaired`);
      el.children = [{ t: 'text', v: out }];
    }
  }
}

function dedupe(ctx, parent, names) {
  for (const name of names) {
    for (const el of kids(parent, name).slice(1)) drop(ctx, parent, el, 'is a duplicate (only one allowed)');
  }
}

// ---------------------------------------------------------------------------
// Namespaces: every prefix in use must be declared
// ---------------------------------------------------------------------------

/**
 * Every prefix in use must be declared (well-known ones are declared on the root, unknown ones are
 * removed). With `allowed` set, elements/attributes/declarations in namespaces that are not in that
 * set are removed too. Each kept element gets `el.ns` (its namespace URI, or null).
 */
function fixNamespaces(root, ctx, allowed) {
  const needed = new Map(); // well-known prefixes that were used without a declaration
  const isKnown = (uri) => !allowed || allowed.has(uri);

  const walk = (el, scope, isRoot) => {
    el.attrs = el.attrs.filter(([k, v]) => !(k.startsWith('xmlns:') && (v === '' || k === 'xmlns:xmlns')));
    let local = scope;
    const decls = el.attrs.filter(([k]) => k === 'xmlns' || k.startsWith('xmlns:'));
    if (decls.length) {
      local = new Map(scope);
      for (const [k, v] of decls) local.set(k === 'xmlns' ? '' : k.slice(6), v);
    }

    const resolve = (prefix) => {
      if (local.has(prefix)) return local.get(prefix);
      if (needed.has(prefix)) return needed.get(prefix);
      const uri = KNOWN_NS[prefix];
      if (uri && isKnown(uri)) needed.set(prefix, uri);
      return uri;
    };

    const ci = el.name.indexOf(':');
    const uri = ci > 0 ? resolve(el.name.slice(0, ci)) : (local.get('') ?? null);
    if (!isRoot) {
      if (uri === undefined) {
        ctx.removed.push(`<${el.name}> uses an undeclared namespace prefix`);
        return false;
      }
      if (uri !== null && !isKnown(uri)) {
        ctx.removed.push(`<${el.name}> is in a namespace the W3C validator does not recognise (${uri})`);
        return false;
      }
    }
    el.ns = uri ?? null;

    el.attrs = el.attrs.filter(([k, v]) => {
      if (k === 'xmlns') return isRoot || isKnown(v);
      if (k.startsWith('xmlns:')) {
        if (isKnown(v)) return true;
        ctx.removed.push(`namespace declaration ${k} (${v}) is not recognised by the W3C validator`);
        return false;
      }
      const i = k.indexOf(':');
      if (i <= 0 || k.startsWith('xml:')) return true;
      const attrUri = resolve(k.slice(0, i));
      if (attrUri === undefined) {
        ctx.removed.push(`attribute ${k} on <${el.name}> uses an undeclared namespace prefix`);
        return false;
      }
      if (!isKnown(attrUri)) {
        ctx.removed.push(`attribute ${k} on <${el.name}> is in a namespace the W3C validator does not recognise`);
        return false;
      }
      return true;
    });

    el.children = el.children.filter((c) => c.t !== 'el' || walk(c, local, false));
    return true;
  };

  walk(root, new Map(), true);
  for (const [p, uri] of needed) {
    if (!root.attrs.some(([k]) => k === `xmlns:${p}`)) {
      root.attrs.push([`xmlns:${p}`, uri]);
      ctx.repaired.push(`declared namespace prefix "${p}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// RSS 2.0
// ---------------------------------------------------------------------------

function sanitiseRss(root, ctx, strict) {
  const version = attr(root, 'version');
  if (version === undefined || !/^\d+\.\d+$/.test(version.trim())) {
    setAttr(root, 'version', '2.0');
    ctx.repaired.push('<rss> version attribute set to 2.0');
  }

  const channels = kids(root, 'channel');
  if (channels.length === 0) throw new FeedError('The RSS feed has no <channel> element');
  for (const extra of channels.slice(1)) drop(ctx, root, extra, 'is an extra channel (only one allowed)');
  const ch = channels[0];

  dedupe(ctx, ch, [
    'title', 'link', 'description', 'language', 'copyright', 'managingEditor', 'webMaster', 'pubDate',
    'lastBuildDate', 'generator', 'docs', 'cloud', 'ttl', 'image', 'rating', 'textInput', 'skipHours', 'skipDays',
  ]);
  check(ctx, ch, 'link', V.uri, 'URI');
  check(ctx, ch, 'docs', V.uri, 'URI');
  check(ctx, ch, 'language', V.lang, 'language tag');
  check(ctx, ch, 'managingEditor', V.mailbox, 'email address');
  check(ctx, ch, 'webMaster', V.mailbox, 'email address');
  check(ctx, ch, 'pubDate', V.date822, 'RFC 822 date');
  check(ctx, ch, 'lastBuildDate', V.date822, 'RFC 822 date');
  check(ctx, ch, 'ttl', V.uint, 'integer');

  for (const img of kids(ch, 'image')) {
    dedupe(ctx, img, ['url', 'title', 'link', 'width', 'height', 'description']);
    check(ctx, img, 'url', V.uri, 'URI');
    check(ctx, img, 'link', V.uri, 'URI');
    check(ctx, img, 'width', V.range(1, 144), 'width (1-144)');
    check(ctx, img, 'height', V.range(1, 400), 'height (1-400)');
    // The W3C validator (and the RSS Advisory Board profile) only accept GIF, JPEG and PNG channel images.
    const imgUrl = kid(img, 'url');
    if (strict && imgUrl) {
      const ext = textOf(imgUrl).trim().split('.').pop().toLowerCase();
      if (/^\w+$/.test(ext) && !['jpg', 'jpeg', 'gif', 'png'].includes(ext)) {
        drop(ctx, ch, img, `uses an image format other than GIF/JPEG/PNG (.${ext})`);
        continue;
      }
    }
    if (!kid(img, 'url') || !kid(img, 'title') || !kid(img, 'link')) {
      drop(ctx, ch, img, 'is missing a required url, title or link');
    }
  }

  for (const cloud of kids(ch, 'cloud')) {
    const required = ['domain', 'port', 'path', 'registerProcedure', 'protocol'];
    if (required.some((a) => !(attr(cloud, a) ?? '').trim()) || !/^\d+$/.test(attr(cloud, 'port').trim())) {
      drop(ctx, ch, cloud, 'is missing required attributes');
    }
  }

  for (const ti of kids(ch, 'textInput')) {
    check(ctx, ti, 'link', V.uri, 'URI');
    if (!['title', 'description', 'name', 'link'].every((n) => kid(ti, n))) {
      drop(ctx, ch, ti, 'is missing a required child element');
    }
  }

  for (const sh of kids(ch, 'skipHours')) check(ctx, sh, 'hour', V.range(0, 23), 'hour (0-23)');
  const dayNames = new Set(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
  for (const sd of kids(ch, 'skipDays')) check(ctx, sd, 'day', (s) => (dayNames.has(s) ? s : null), 'day name');

  for (const n of ['title', 'link', 'description']) {
    if (!kid(ch, n)) ctx.warnings.push(`channel has no <${n}> (required by RSS 2.0, cannot be invented)`);
  }

  for (const item of kids(ch, 'item')) {
    if (!sanitiseItem(item, ctx)) drop(ctx, ch, item, 'has neither a title nor a description');
  }
}

function sanitiseItem(item, ctx) {
  dedupe(ctx, item, ['title', 'link', 'description', 'author', 'comments', 'pubDate', 'guid', 'source']);
  check(ctx, item, 'link', V.uri, 'URI');
  check(ctx, item, 'comments', V.uri, 'URI');
  check(ctx, item, 'author', V.mailbox, 'email address');
  check(ctx, item, 'pubDate', V.date822, 'RFC 822 date');

  for (const g of kids(item, 'guid')) {
    const p = attr(g, 'isPermaLink');
    if (p !== undefined && p !== 'true' && p !== 'false') {
      delAttr(g, 'isPermaLink');
      ctx.repaired.push('<guid> invalid isPermaLink attribute removed');
    }
    if (textOf(g).trim() === '') drop(ctx, item, g, 'is empty');
  }

  for (const s of kids(item, 'source')) {
    const url = rfc.repairUri(attr(s, 'url') ?? '');
    if (!url) drop(ctx, item, s, 'has a missing or invalid url attribute');
    else setAttr(s, 'url', url);
  }

  for (const e of kids(item, 'enclosure')) {
    const url = rfc.repairUri(attr(e, 'url') ?? '');
    const type = (attr(e, 'type') ?? '').trim();
    if (!url || !rfc.isMime(type)) {
      drop(ctx, item, e, 'has a missing or invalid url/type attribute');
      continue;
    }
    setAttr(e, 'url', url);
    setAttr(e, 'type', type);
    const len = (attr(e, 'length') ?? '').trim();
    if (!/^\d+$/.test(len)) {
      // Required by the spec, but absent from most podcast feeds. "0" means "unknown".
      setAttr(e, 'length', '0');
      ctx.repaired.push('<enclosure> missing/invalid length set to 0');
    } else {
      setAttr(e, 'length', len);
    }
  }

  // RSS 2.0: at least one of title or description must be present.
  return ['title', 'description'].some((n) => {
    const e = kid(item, n);
    return e !== undefined && textOf(e).trim() !== '';
  });
}

// ---------------------------------------------------------------------------
// Atom 1.0 (RFC 4287)
// ---------------------------------------------------------------------------

function checkType(ctx, el, allowMime) {
  const t = attr(el, 'type');
  if (t === undefined) return;
  const v = t.trim();
  if (v === 'text' || v === 'html' || v === 'xhtml' || (allowMime && rfc.isMime(v))) {
    if (v !== t) setAttr(el, 'type', v);
    return;
  }
  delAttr(el, 'type');
  ctx.repaired.push(`<${el.name}> invalid type attribute removed`);
}

function sanitisePeople(ctx, parent) {
  for (const p of [...kids(parent, 'author'), ...kids(parent, 'contributor')]) {
    dedupe(ctx, p, ['name', 'email', 'uri']);
    check(ctx, p, 'email', V.addrSpec, 'email address');
    check(ctx, p, 'uri', V.iriRef, 'IRI');
    const name = kid(p, 'name');
    if (!name || textOf(name).trim() === '') drop(ctx, parent, p, 'has no name');
  }
}

function sanitiseLinks(ctx, parent) {
  for (const l of kids(parent, 'link')) {
    const href = (attr(l, 'href') ?? '').trim();
    const rel = attr(l, 'rel')?.trim();
    const relOk = rel === undefined || /^(?:[A-Za-z][A-Za-z0-9+.\-]*:\S+|[A-Za-z0-9._-]+)$/.test(rel);
    if (!rfc.isIriRef(href) || !relOk) {
      drop(ctx, parent, l, 'has a missing or invalid href/rel');
      continue;
    }
    setAttr(l, 'href', href);
    const len = attr(l, 'length');
    if (len !== undefined && !/^\d+$/.test(len.trim())) delAttr(l, 'length');
    const lang = attr(l, 'hreflang');
    if (lang !== undefined && !rfc.isLangTag(lang.trim())) delAttr(l, 'hreflang');
    const type = attr(l, 'type');
    if (type !== undefined && !rfc.isMime(type.trim())) delAttr(l, 'type');
  }
}

function sanitiseCategories(ctx, parent) {
  for (const c of kids(parent, 'category')) {
    if ((attr(c, 'term') ?? '').trim() === '') {
      drop(ctx, parent, c, 'has no term');
      continue;
    }
    const scheme = attr(c, 'scheme');
    if (scheme !== undefined && !rfc.isIri(scheme.trim())) delAttr(c, 'scheme');
  }
}

function sanitiseAtom(root, ctx) {
  dedupe(ctx, root, ['id', 'title', 'subtitle', 'updated', 'rights', 'icon', 'logo', 'generator']);
  check(ctx, root, 'id', V.iri, 'IRI');
  check(ctx, root, 'updated', V.date3339, 'RFC 3339 date');
  check(ctx, root, 'icon', V.iriRef, 'IRI');
  check(ctx, root, 'logo', V.iriRef, 'IRI');
  for (const n of ['title', 'subtitle', 'rights']) kids(root, n).forEach((e) => checkType(ctx, e, false));
  sanitisePeople(ctx, root);
  sanitiseLinks(ctx, root);
  sanitiseCategories(ctx, root);

  for (const n of ['id', 'title', 'updated']) {
    if (!kid(root, n)) ctx.warnings.push(`feed has no valid <${n}> (required by RFC 4287, cannot be invented)`);
  }

  for (const entry of kids(root, 'entry')) {
    const problem = sanitiseEntry(entry, ctx);
    if (problem) drop(ctx, root, entry, problem);
  }
}

function sanitiseEntry(entry, ctx) {
  dedupe(ctx, entry, ['id', 'title', 'updated', 'published', 'rights', 'summary', 'content', 'source']);
  check(ctx, entry, 'id', V.iri, 'IRI');
  check(ctx, entry, 'updated', V.date3339, 'RFC 3339 date');
  check(ctx, entry, 'published', V.date3339, 'RFC 3339 date');
  for (const n of ['title', 'summary', 'rights']) kids(entry, n).forEach((e) => checkType(ctx, e, false));
  kids(entry, 'content').forEach((e) => checkType(ctx, e, true));
  sanitisePeople(ctx, entry);
  sanitiseLinks(ctx, entry);
  sanitiseCategories(ctx, entry);

  const missing = ['id', 'title', 'updated'].filter((n) => !kid(entry, n));
  return missing.length ? `is missing a valid ${missing.join(', ')} (required by RFC 4287)` : null;
}

// ---------------------------------------------------------------------------
// Feed-wide passes: HTML content and the self link
// ---------------------------------------------------------------------------

const localName = (el) => el.name.slice(el.name.indexOf(':') + 1);

function isHtmlElement(el, kind) {
  if (el.ns === CONTENT_NS && localName(el) === 'encoded') return true;
  if ((kind === 'rss' || kind === 'rdf') && el.name === 'description') return true;
  if (kind === 'atom' && el.ns === ATOM_NS && ['summary', 'content', 'title', 'subtitle', 'rights'].includes(el.name)) {
    return (attr(el, 'type') ?? 'text').trim() === 'html';
  }
  return false;
}

/** Removes scripts, event handlers and CSS that the W3C validator rejects from HTML-carrying elements. */
function cleanHtmlContent(el, kind, ctx) {
  for (const c of el.children) {
    if (c.t !== 'el') continue;
    if (!isHtmlElement(c, kind)) {
      cleanHtmlContent(c, kind, ctx);
      continue;
    }
    if (!c.children.every((n) => n.t === 'text' || n.t === 'cdata')) continue;
    const html = c.children.map((n) => n.v).join('');
    const cleaned = sanitiseHtml(html);
    if (cleaned === html) continue;
    const cdata = c.children.some((n) => n.t === 'cdata') && !cleaned.includes(']]>');
    c.children = [{ t: cdata ? 'cdata' : 'text', v: cleaned }];
    ctx.repaired.push(`<${c.name}> unsafe HTML removed (scripts, event handlers, or CSS the W3C validator rejects)`);
  }
}

/** The feed's own address is where it is served from, so point rel="self" at the proxy URL. */
function setSelfLink(root, kind, selfUrl, ctx) {
  const isSelf = (c) => c.t === 'el' && c.ns === ATOM_NS && localName(c) === 'link' && attr(c, 'rel') === 'self';
  const holder = kind === 'rss' ? kid(root, 'channel') : root;
  if (!holder) return;

  const existing = holder.children.filter(isSelf);
  if (existing.length) {
    for (const extra of existing.slice(1)) drop(ctx, holder, extra, 'is a duplicate rel="self" link');
    if (attr(existing[0], 'href') !== selfUrl) {
      setAttr(existing[0], 'href', selfUrl);
      ctx.repaired.push('rel="self" link now points at the proxy URL');
    }
    return;
  }

  let name = 'link';
  let type = 'application/atom+xml';
  if (kind === 'rss') {
    let prefix = root.attrs.find(([k, v]) => k.startsWith('xmlns:') && v === ATOM_NS)?.[0].slice(6);
    if (!prefix) {
      prefix = 'atom';
      root.attrs.push(['xmlns:atom', ATOM_NS]);
    }
    name = `${prefix}:link`;
    type = 'application/rss+xml';
  }
  const link = { t: 'el', name, ns: ATOM_NS, attrs: [['href', selfUrl], ['rel', 'self'], ['type', type]], children: [] };
  const firstItem = holder.children.findIndex((c) => c.t === 'el' && (c.name === 'item' || c.name === 'entry'));
  holder.children.splice(firstItem < 0 ? holder.children.length : firstItem, 0, link);
  ctx.repaired.push('added a rel="self" link pointing at the proxy URL');
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function detectKind(root) {
  if (root.name === 'rss') return 'rss';
  if (root.name === 'feed') {
    const ns = attr(root, 'xmlns');
    if (ns === undefined) {
      root.attrs.unshift(['xmlns', ATOM_NS]);
      return 'atom';
    }
    return ns.trim() === ATOM_NS ? 'atom' : 'other'; // e.g. Atom 0.3 is not RFC 4287
  }
  if (/(^|:)RDF$/.test(root.name)) return 'rdf';
  if (/:feed$/.test(root.name)) return 'other';
  return null;
}

/** Newest valid date inside the feed (used for Last-Modified when the origin sends none). */
function newestDate(root, kind) {
  let max = 0;
  const scan = (el, names) => {
    for (const c of el.children) {
      if (c.t === 'el' && names.includes(c.name)) {
        const ms = Date.parse(textOf(c).trim());
        if (ms > max) max = ms;
      }
    }
  };
  if (kind === 'rss') {
    const ch = kid(root, 'channel');
    if (ch) {
      scan(ch, ['lastBuildDate', 'pubDate']);
      for (const item of kids(ch, 'item')) scan(item, ['pubDate']);
    }
  } else if (kind === 'atom') {
    scan(root, ['updated']);
    for (const entry of kids(root, 'entry')) scan(entry, ['updated', 'published']);
  }
  return max > 0 ? new Date(max) : null;
}

/**
 * @param {string} text  the upstream response, already decoded to a string
 * @param {{ selfUrl?: string, relaxed?: boolean }} [options]
 *        selfUrl: the URL this feed is served from (used for rel="self")
 *        relaxed: skip the rules that remove content only because the W3C validator dislikes it
 *                 (unrecognised namespaces, non-GIF/JPEG/PNG channel images, unsafe HTML/CSS)
 * @returns {{ xml: string, kind: string, removed: string[], repaired: string[], warnings: string[] }}
 * @throws {FeedError} if the input is not an RSS/Atom feed at all
 */
export function sanitiseFeed(text, { selfUrl = null, relaxed = false } = {}) {
  const clean = text.replace(/^\uFEFF/, '').replace(INVALID_XML_CHARS, '');
  const { root, prolog } = parseXml(clean, isTextOnly);
  if (!root) throw new FeedError('The upstream response is not XML');

  const kind = detectKind(root);
  if (!kind) {
    throw new FeedError(`The upstream response is not an RSS or Atom feed (root element is <${root.name}>)`);
  }

  const ctx = { removed: [], repaired: [], warnings: [] };
  fixNamespaces(root, ctx, relaxed ? null : new Set(VALIDATOR.knownNamespaces));
  if (kind === 'rss') sanitiseRss(root, ctx, !relaxed);
  else if (kind === 'atom') sanitiseAtom(root, ctx);

  if (!relaxed && kind !== 'other') cleanHtmlContent(root, kind, ctx);
  if (selfUrl && (kind === 'rss' || kind === 'atom')) setSelfLink(root, kind, selfUrl, ctx);

  return { xml: serialize(root, prolog), kind, newestDate: newestDate(root, kind), ...ctx };
}
