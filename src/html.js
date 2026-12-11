// Cleans the HTML that feeds carry inside <description>, <content:encoded>, Atom <content type="html"> ...
//
// It applies the same allow-lists as the W3C feed validator (see validator-data.js), so what it
// keeps is what the validator accepts:
//   - elements the validator does not accept (<script>, <iframe>, <object>, <style> ...) are removed;
//     for script/style/iframe/object/applet the content goes too, for others only the tag does
//   - on* event-handler attributes are removed
//   - javascript:/vbscript: URLs in href/src are removed
//   - style="" keeps only the declarations the validator accepts
//
// Everything else is left byte-for-byte as it was. This is a tag scanner, not a full HTML parser:
// it is meant to satisfy feed validators, and is not a substitute for sanitising HTML before you
// display it in a page.

import { VALIDATOR } from './validator-data.js';

const ELEMENTS = new Set(VALIDATOR.acceptableElements);
const PROPERTIES = new Set(VALIDATOR.cssProperties);
const KEYWORDS = new Set(VALIDATOR.cssKeywords);
const VALID_VALUE = new RegExp(VALIDATOR.cssValueRegex);

// Removed together with everything between the opening and closing tag.
const WITH_CONTENT = 'script|style|iframe|object|applet|noscript|template';
const BLOCKS = new RegExp(`<(${WITH_CONTENT})\\b[^>]*?(?:/>|>[\\s\\S]*?</\\1\\s*>)`, 'gi');

const TAG = /<!--[\s\S]*?-->|<(\/?)([A-Za-z][A-Za-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const ATTR = /(\s*)([^\s"'<>/=]+)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Port of the validator's checkStyle(): the unsafe parts of a style attribute (empty = safe). */
export function unsafeCss(style) {
  if (!/^(?:[:,;#%.\sa-zA-Z0-9!]|\w-\w|'[\s\w]+'|"[\s\w]+"|\([\d,\s]+\))*$/.test(style)) return [style];
  if (!/^(?:\s*[-\w]+\s*:\s*[^:;]*(?:;|$))*$/.test(style)) return [style];

  const unsafe = [];
  for (const m of style.toLowerCase().matchAll(/([-\w]+)\s*:\s*([^:;]*)/g)) {
    const [, prop, value] = m;
    if (!PROPERTIES.has(prop)) {
      if (!unsafe.includes(prop)) unsafe.push(prop);
    } else if (['background', 'border', 'margin', 'padding'].includes(prop.split('-')[0])) {
      for (const keyword of value.split(/\s+/).filter(Boolean)) {
        if (!KEYWORDS.has(keyword) && !VALID_VALUE.test(keyword) && !unsafe.includes(keyword)) unsafe.push(keyword);
      }
    }
  }
  return unsafe;
}

/** Splits a style attribute into declarations, ignoring ";" inside parentheses and quotes. */
function splitDeclarations(style) {
  const out = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < style.length; i++) {
    const ch = style[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      out.push(style.slice(start, i));
      start = i + 1;
    }
  }
  out.push(style.slice(start));
  return out.map((d) => d.trim()).filter(Boolean);
}

/** Returns the style with only validator-safe declarations, or null if none are left. */
function cleanStyle(style) {
  if (unsafeCss(style).length === 0) return style; // already fine: leave untouched
  const kept = splitDeclarations(style).filter((d) => unsafeCss(d + ';').length === 0);
  return kept.length ? kept.join('; ') + ';' : null;
}

const decodeAttr = (v) =>
  v.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos|colon|tab|newline));/gi, (m, hex, dec, name) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (dec) return String.fromCodePoint(parseInt(dec, 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', tab: '\t', newline: '\n' }[name.toLowerCase()];
  });

const isScriptUrl = (v) => /^(?:javascript|vbscript):/i.test(decodeAttr(v).replace(/[\u0000-\u0020\u007f-\u009f]+/g, ''));

function cleanAttributes(attrs) {
  // Group 1 is the whitespace before the attribute, so a removed attribute leaves no double space.
  return attrs.replace(ATTR, (whole, space, name, assign, dq, sq, bare) => {
    const lower = name.toLowerCase();
    const value = dq ?? sq ?? bare;
    if (lower.startsWith('on')) return '';
    if (value === undefined) return whole;
    if ((lower === 'href' || lower === 'src' || lower === 'xlink:href') && isScriptUrl(value)) return '';
    if (lower === 'style') {
      const cleaned = cleanStyle(decodeAttr(value));
      if (cleaned === decodeAttr(value)) return whole;
      if (cleaned === null) return '';
      return `${space}${name}="${cleaned.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`;
    }
    return whole;
  });
}

export function sanitiseHtml(html) {
  if (!html.includes('<')) return html;
  return html
    .replace(BLOCKS, '')
    .replace(TAG, (whole, closing, name, attrs) => {
      if (name === undefined) return whole; // comment
      if (!ELEMENTS.has(name.toLowerCase())) return ''; // unwrap: drop the tag, keep the text between
      if (closing || !attrs) return whole;
      const cleaned = cleanAttributes(attrs);
      return cleaned === attrs ? whole : `<${name}${cleaned}>`;
    });
}
