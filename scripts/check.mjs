// Usage: npm run check -- <feed.xml> [cleaned-output.xml]
//
// Runs a feed file through the exact same code the Worker uses and prints what
// was removed / repaired. Get a feed onto disk with:  curl -L -o feed.xml <url>
import fs from 'node:fs';
import { decodeBody } from '../src/encoding.js';
import { sanitiseFeed, FeedError } from '../src/sanitise.js';

const [file, out] = process.argv.slice(2);
if (!file) {
  console.error('Usage: npm run check -- <feed.xml> [cleaned-output.xml]');
  process.exit(2);
}

try {
  const result = sanitiseFeed(decodeBody(new Uint8Array(fs.readFileSync(file))));
  const list = (title, items) => {
    console.log(`\n${title}: ${items.length}`);
    items.forEach((i) => console.log(`  - ${i}`));
  };
  console.log(`Feed type: ${result.kind}`);
  list('Removed', result.removed);
  list('Repaired', result.repaired);
  list('Warnings (not fixable, left as is)', result.warnings);
  if (out) {
    fs.writeFileSync(out, result.xml);
    console.log(`\nCleaned feed written to ${out}`);
  }
} catch (err) {
  if (err instanceof FeedError) {
    console.error(`Not a usable feed: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
