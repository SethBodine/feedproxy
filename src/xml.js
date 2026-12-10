// A small, dependency-free, *forgiving* XML parser and a *strict* serializer.
//
// Workers have no DOMParser, and a strict parser would simply reject a feed
// that has one stray "&". This parser accepts broken input and builds a tree;
// the serializer then always writes well-formed XML.
//
// Repairs made while parsing:
//   - bare "&" and unknown/HTML entities (&nbsp; etc.)
//   - "<" in text that is not a tag
//   - unclosed / mis-nested / stray end tags
//   - unquoted, unterminated or duplicate attributes
//   - DOCTYPE declarations are dropped (no entity expansion, ever)
//   - unescaped markup inside text-only elements (e.g. <description><p>hi</p>)
//     is kept as escaped text, which is what the publisher meant

const NAME_START =
  ':A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D' +
  '\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const NAME_CHARS = NAME_START + '\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040';

const NAME_TOKEN = new RegExp(`[${NAME_START}][${NAME_CHARS}]*`, 'uy');
const NAME_FULL = new RegExp(`^[${NAME_START}][${NAME_CHARS}]*$`, 'u');
const ATTR_NAME = /[^\s=/>"'<]+/y;

const MAX_DEPTH = 200;

// These can never contain themselves, so a new one implicitly closes an unclosed previous one.
const NON_NESTING = new Set(['item', 'entry']);

const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 13;

export function isQName(s) {
  if (!NAME_FULL.test(s)) return false;
  const parts = s.split(':');
  return parts.length <= 2 && parts.every((p) => p !== '');
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

const XML_ENTITIES = new Map([
  ['lt', '<'],
  ['gt', '>'],
  ['amp', '&'],
  ['quot', '"'],
  ['apos', "'"],
]);

const HTML_ENTITIES = new Map();
{
  const latin1 =
    'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 ' +
    'acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde ' +
    'Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute ' +
    'Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde ' +
    'auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc ' +
    'otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';
  latin1.split(' ').forEach((name, i) => HTML_ENTITIES.set(name, 160 + i));

  const extra = {
    OElig: 338, oelig: 339, Scaron: 352, scaron: 353, Yuml: 376, fnof: 402, circ: 710, tilde: 732,
    ensp: 8194, emsp: 8195, thinsp: 8201, zwnj: 8204, zwj: 8205, ndash: 8211, mdash: 8212,
    lsquo: 8216, rsquo: 8217, sbquo: 8218, ldquo: 8220, rdquo: 8221, bdquo: 8222, dagger: 8224,
    Dagger: 8225, bull: 8226, hellip: 8230, permil: 8240, prime: 8242, Prime: 8243, lsaquo: 8249,
    rsaquo: 8250, euro: 8364, trade: 8482, larr: 8592, uarr: 8593, rarr: 8594, darr: 8595,
    harr: 8596, minus: 8722, infin: 8734, ne: 8800, le: 8804, ge: 8805, hearts: 9829,
  };
  for (const [k, v] of Object.entries(extra)) HTML_ENTITIES.set(k, v);
}

const isXmlChar = (cp) =>
  cp === 9 || cp === 10 || cp === 13 ||
  (cp >= 0x20 && cp <= 0xd7ff) ||
  (cp >= 0xe000 && cp <= 0xfffd) ||
  (cp >= 0x10000 && cp <= 0x10ffff);

const ENTITY_RE = /&(?:#x([0-9A-Fa-f]+)|#([0-9]+)|([A-Za-z][A-Za-z0-9]*));/g;

/** Decode character/entity references. Anything unrecognised stays literal text. */
export function decodeEntities(s) {
  if (!s.includes('&')) return s;
  return s.replace(ENTITY_RE, (whole, hex, dec, name) => {
    if (name) {
      if (XML_ENTITIES.has(name)) return XML_ENTITIES.get(name);
      if (HTML_ENTITIES.has(name)) return String.fromCodePoint(HTML_ENTITIES.get(name));
      return whole;
    }
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return isXmlChar(cp) ? String.fromCodePoint(cp) : '';
  });
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/**
 * @param {string} src
 * @param {(rootName: string, name: string, attrs: string[][]) => boolean} isTextOnly
 *        elements for which everything up to the matching end tag is text
 * @returns {{ root: object|null, prolog: object[] }}
 */
export function parseXml(src, isTextOnly) {
  const doc = { t: 'doc', children: [] };
  const stack = [doc];
  const n = src.length;
  let i = 0;
  let rootName = null;

  const cur = () => stack[stack.length - 1];

  const pushText = (parent, s) => {
    if (!s || parent === doc) return;
    const last = parent.children[parent.children.length - 1];
    if (last && last.t === 'text') last.v += s;
    else parent.children.push({ t: 'text', v: s });
  };

  // Finds where a text-only element really ends, or null to parse it normally.
  function scanRaw(from, name) {
    let pos = from;
    let firstTag = -1; // if the element turns out to be unclosed, its text stops at the first tag
    for (;;) {
      const lt = src.indexOf('<', pos);
      if (lt === -1) return null;
      if (src.startsWith('<![CDATA[', lt)) {
        const ce = src.indexOf(']]>', lt + 9);
        if (ce === -1) return null;
        pos = ce + 3;
        continue;
      }
      const closing = src[lt + 1] === '/';
      NAME_TOKEN.lastIndex = lt + (closing ? 2 : 1);
      const m = NAME_TOKEN.exec(src);
      if (m) {
        if (firstTag === -1) firstTag = lt;
        if (closing && m[0] === name) return { end: lt, closed: true };
        if (closing && stack.some((e) => e.name === m[0])) return { end: firstTag, closed: false };
        if (!closing && m[0] === name) return { end: firstTag, closed: false };
      }
      pos = lt + 1;
    }
  }

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      pushText(cur(), decodeEntities(src.slice(i)));
      break;
    }
    if (lt > i) pushText(cur(), decodeEntities(src.slice(i, lt)));
    i = lt;

    // <!-- comment -->
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      const body = src.slice(i + 4, end === -1 ? n : end);
      i = end === -1 ? n : end + 3;
      if (!body.includes('--') && !body.endsWith('-')) cur().children.push({ t: 'comment', v: body });
      continue;
    }

    // <![CDATA[ ... ]]>
    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      const body = src.slice(i + 9, end === -1 ? n : end);
      i = end === -1 ? n : end + 3;
      if (cur() !== doc && body) cur().children.push({ t: 'cdata', v: body });
      continue;
    }

    // <!DOCTYPE ...> and friends: skipped
    if (src[i + 1] === '!') {
      let j = i + 2;
      let depth = 0;
      for (; j < n; j++) {
        const ch = src[j];
        if (ch === '[') depth++;
        else if (ch === ']') depth--;
        else if (ch === '>' && depth <= 0) break;
      }
      i = Math.min(j + 1, n);
      continue;
    }

    // <?processing-instruction?> (the XML declaration itself is dropped and rewritten)
    if (src[i + 1] === '?') {
      const end = src.indexOf('?>', i + 2);
      const body = src.slice(i + 2, end === -1 ? n : end);
      i = end === -1 ? n : end + 2;
      const m = /^([^\s?]+)(?:\s+([\s\S]*))?$/.exec(body);
      if (m && m[1].toLowerCase() !== 'xml' && isQName(m[1]) && !m[1].includes(':')) {
        cur().children.push({ t: 'pi', target: m[1], v: m[2] || '' });
      }
      continue;
    }

    // </end-tag>
    if (src[i + 1] === '/') {
      const end = src.indexOf('>', i + 2);
      const name = src.slice(i + 2, end === -1 ? n : end).trim();
      i = end === -1 ? n : end + 1;
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      continue; // an end tag matching nothing is ignored
    }

    // <start-tag attr="value">
    NAME_TOKEN.lastIndex = i + 1;
    const nm = NAME_TOKEN.exec(src);
    if (!nm || !isQName(nm[0])) {
      pushText(cur(), '<'); // a literal "<" in text
      i++;
      continue;
    }
    const name = nm[0];
    let j = NAME_TOKEN.lastIndex;
    const attrs = [];
    let selfClose = false;

    while (j < n) {
      while (j < n && isWs(src.charCodeAt(j))) j++;
      const ch = src[j];
      if (ch === undefined) break;
      if (ch === '>') { j++; break; }
      if (ch === '/') {
        if (src[j + 1] === '>') { selfClose = true; j += 2; break; }
        j++;
        continue;
      }
      if (ch === '<') break; // a new tag starts: this one was never closed

      ATTR_NAME.lastIndex = j;
      const am = ATTR_NAME.exec(src);
      if (!am) { j++; continue; }
      j = ATTR_NAME.lastIndex;

      let k = j;
      while (k < n && isWs(src.charCodeAt(k))) k++;
      let value = null;
      if (src[k] === '=') {
        k++;
        while (k < n && isWs(src.charCodeAt(k))) k++;
        const q = src[k];
        if (q === '"' || q === "'") {
          const close = src.indexOf(q, k + 1);
          if (close === -1 || src.slice(k + 1, close).includes('<')) {
            const gt = src.indexOf('>', k + 1); // unterminated quote: stop at end of tag
            value = src.slice(k + 1, gt === -1 ? n : gt);
            j = gt === -1 ? n : gt;
          } else {
            value = src.slice(k + 1, close);
            j = close + 1;
          }
        } else {
          let e = k;
          while (e < n && !isWs(src.charCodeAt(e)) && src[e] !== '>') e++;
          value = src.slice(k, e);
          j = e;
        }
      }
      // Attributes without a value, invalid names and duplicates are dropped.
      if (value !== null && isQName(am[0]) && !attrs.some((a) => a[0] === am[0])) {
        attrs.push([am[0], decodeEntities(value).replace(/[\t\n\r]/g, ' ')]);
      }
    }
    i = j;

    if (NON_NESTING.has(name)) {
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
    }

    if (stack.length > MAX_DEPTH) continue; // hostile nesting: ignore the tag

    const el = { t: 'el', name, attrs, children: [] };
    if (rootName === null) rootName = name;

    if (!selfClose && cur() !== doc && isTextOnly(rootName, name, attrs)) {
      const found = scanRaw(i, name);
      if (found) {
        const raw = src.slice(i, found.end);
        let p = 0;
        while (p < raw.length) {
          const cs = raw.indexOf('<![CDATA[', p);
          if (cs === -1) {
            pushText(el, decodeEntities(raw.slice(p)));
            break;
          }
          if (cs > p) pushText(el, decodeEntities(raw.slice(p, cs)));
          const ce = raw.indexOf(']]>', cs + 9);
          el.children.push({ t: 'cdata', v: raw.slice(cs + 9, ce) });
          p = ce + 3;
        }
        cur().children.push(el);
        if (found.closed) {
          const gt = src.indexOf('>', found.end);
          i = gt === -1 ? n : gt + 1;
        } else {
          i = found.end;
        }
        continue;
      }
    }

    cur().children.push(el);
    if (!selfClose) stack.push(el);
  }

  const rootIdx = doc.children.findIndex((c) => c.t === 'el');
  if (rootIdx === -1) return { root: null, prolog: [] };
  return { root: doc.children[rootIdx], prolog: doc.children.slice(0, rootIdx) };
}

// ---------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------

const escText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

function write(node, out) {
  switch (node.t) {
    case 'text':
      out.push(escText(node.v));
      break;
    case 'cdata':
      out.push('<![CDATA[', node.v, ']]>');
      break;
    case 'comment':
      out.push('<!--', node.v, '-->');
      break;
    case 'pi':
      out.push('<?', node.target, node.v ? ' ' + node.v : '', '?>');
      break;
    case 'el':
      out.push('<', node.name);
      for (const [k, v] of node.attrs) out.push(' ', k, '="', escAttr(v), '"');
      if (node.children.length === 0) {
        out.push('/>');
      } else {
        out.push('>');
        for (const c of node.children) write(c, out);
        out.push('</', node.name, '>');
      }
      break;
  }
}

export function serialize(root, prolog = []) {
  const out = ['<?xml version="1.0" encoding="UTF-8"?>\n'];
  for (const p of prolog) {
    write(p, out);
    out.push('\n');
  }
  write(root, out);
  out.push('\n');
  return out.join('');
}
