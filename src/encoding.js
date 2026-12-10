// Decode the upstream bytes to a string.
// Order of precedence (RFC 7303): byte-order mark, HTTP charset, XML declaration, UTF-8.

export function decodeBody(bytes, contentType = '') {
  let label;

  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = 'utf-8';
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) label = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = 'utf-16be';
  else if (bytes[0] === 0x3c && bytes[1] === 0x00) label = 'utf-16le';
  else if (bytes[0] === 0x00 && bytes[1] === 0x3c) label = 'utf-16be';
  else {
    const http = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType);
    if (http) {
      label = http[1];
    } else {
      const head = new TextDecoder('latin1').decode(bytes.subarray(0, 256));
      const decl = /^\s*<\?xml[^>]*\sencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head);
      label = decl ? decl[1] : 'utf-8';
    }
  }

  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes); // unknown label
  }
}
