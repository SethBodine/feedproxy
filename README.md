# RSS cleaner proxy

A Cloudflare Worker that fetches an RSS/Atom feed, removes anything that is not valid, and serves the result. Nothing else is changed. No runtime dependencies.

```
https://rssproxy.dev/p=https://example.com/feed.xml
```

The target may also be percent-encoded, and may carry its own query string (`/p=https://example.com/feed?a=1&b=2`).

---

## Deploy: GitHub repo → Cloudflare (auto-deploy on push)

The code lives in **your GitHub repository**; **Cloudflare pulls it and builds/deploys it** every time you push.

Cloudflare has two products that can host this, and the project's URL tells you which you created:

| URL ends in | Product | Use section |
|---|---|---|
| `*.pages.dev` (e.g. `rssfeedproxy.pages.dev`) | **Pages** | **Option A** |
| `*.workers.dev` | **Workers** | **Option B** |

Both run the same code from `src/`. Pick one; don't create both.

### 0. Put the code in GitHub (both options)

```bash
git init
git add .
git commit -m "RSS cleaner proxy"
git branch -M main
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

`package.json` and `wrangler.toml` must be at the **root** of the repository (they already are). Do not commit `dist/` or `node_modules/` (`.gitignore` covers both).

### Option A: Cloudflare Pages (`*.pages.dev`)

Pages only serves static files **unless it finds a `_worker.js` in the build output directory**. This repo generates that file with `npm run build` (it bundles `src/` into `dist/_worker.js`). If the build command and output directory are not set, Pages has nothing to serve and every URL returns **404**.

In the dashboard: **Workers & Pages → your project (`rssfeedproxy`) → Settings → Build → Build configuration → Edit**, and set exactly:

| Setting | Value |
|---|---|
| Framework preset | `None` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Root directory | *(leave empty / `/`)* |
| Production branch | `main` |

Save, then **Deployments → (latest) → Retry deployment**, or just push any new commit. Cloudflare runs `npm install`, then the build command, then publishes `dist/`.

Test:

```bash
curl -i "https://rssfeedproxy.pages.dev/p=https://github.com/cloudflare/workers-sdk/releases.atom"
```

Expect `200`, `Content-Type: application/atom+xml`, and `X-Feed-Removed` / `X-Feed-Repaired` headers. `https://rssfeedproxy.pages.dev/` on its own returns a short usage message (`400`), which proves the Worker is running.

Custom domain: project → **Custom domains → Set up a custom domain**.

### Option B: Cloudflare Workers (`*.workers.dev`)

1. Dashboard → **Workers & Pages → Create application → Import a repository** (the **Workers** flow, not Pages) and select the repo.
2. **Project name must be `rss-proxy`**, identical to `name` in `wrangler.toml`, or the build fails.
3. Build command: *(empty)*. Deploy command: `npx wrangler deploy`. Root directory: `/`.
4. **Save and Deploy**. Custom domain: Worker → **Settings → Domains & Routes → Add → Custom domain**, or uncomment `routes` in `wrangler.toml`.

Test: `curl -i "https://rss-proxy.<your-subdomain>.workers.dev/p=https://github.com/cloudflare/workers-sdk/releases.atom"`

### Updating

Commit and push to `main`; Cloudflare rebuilds and deploys. Build logs are under **Deployments**.

### Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Every URL returns **404** on `*.pages.dev` | Pages found no `_worker.js`. Set **Build command** `npm run build` and **Output directory** `dist`, then redeploy (Option A). |
| Build log: `npm: not found` / `esbuild: not found` | `package.json` isn't at the repo root, or wasn't pushed. |
| Build log complains about `wrangler.toml` on Pages | That file is only for Option B. Send me the exact message; renaming it to `wrangler.workers.toml` is the fallback. |
| Workers build fails mentioning the name | Project name ≠ `name` in `wrangler.toml` (Option B). |
| `400 Usage: /p=...` | URL must look like `/p=https://…` |
| `403 That host is not allowed` | Private/loopback hosts are blocked on purpose. |
| `422 … not an RSS or Atom feed` | The upstream returned HTML or other non-feed content. |
| `502 Upstream returned HTTP 403/520/…` | The feed's server is rejecting the request. The proxy already retries once with browser-style headers; the message says `(also after retrying…)` if that failed too. See *Sites that block the proxy* below. |
| Edge caching not happening | The Cache API only works on a custom domain, not `*.pages.dev` / `*.workers.dev`. |

Docs: Pages advanced mode <https://developers.cloudflare.com/pages/functions/advanced-mode/> · Workers Builds <https://developers.cloudflare.com/workers/ci-cd/builds/>. Dashboard labels move around occasionally.

---

### Sites that block the proxy

Some sites sit behind a bot filter that rejects requests from cloud servers even though the same URL works in your browser. A `520`–`530` status is Cloudflare's way of saying the *site's* origin or filter reacted badly to the request.

- The proxy first sends the plain User-Agent `RSSProxy/1.0`. Some sites reject browser-style User-Agents from non-browser clients: cybersecuritynews.com answers `520` to Chrome-style and `Mozilla/5.0 (compatible; …)` strings, but serves `RSSProxy/1.0`, `curl/x` and most other plain ones (tested). Other sites block the opposite way, so on `403`, `406` or `520`–`530` the proxy retries once with a Chrome-style User-Agent and full browser headers.
- To change the first User-Agent, add an environment variable `UPSTREAM_USER_AGENT` (use a **non-browser** value such as `RSSProxy/1.0` or `curl/8.0` unless you know the site wants a browser one) (Pages: **Settings → Variables and Secrets**; Workers: same place) and redeploy.
- If `UPSTREAM_USER_AGENT` is set, it is tried first, then the built-in `RSSProxy/1.0`, then the browser-style request, so a bad value cannot break feeds. Surrounding spaces and quote marks in the value are stripped.
- When every attempt fails, the `502` body lists each attempt: where the User-Agent came from (variable or built-in), its exact value in quotes, every redirect hop with its status, and a `proxy build` marker so you can tell which version is deployed. Example:

  ```
  Upstream returned HTTP 520 (also after retrying with browser-style headers)

  attempt 1 (UPSTREAM_USER_AGENT variable, User-Agent "Mozilla/5.0 …"): https://example.com/feed -> 301 ; https://example.com/feed/ -> 520
  attempt 2 (built-in default, User-Agent "RSSProxy/1.0"): …
  attempt 3 (browser-style headers): …
  (proxy build 2026-12-11-diag2)
  ```

  The User-Agent value is shown to anyone who triggers an error, so don't put anything secret in it.
- Errors are never cached. If you changed something and still see an old error for a few minutes, test with a throwaway query string on the *target* URL, e.g. `/p=https://example.com/feed?x=1`.
- Subrequests from a Worker to another Cloudflare-hosted site carry a `CF-Worker` header that some sites' rules block. That header can't be removed from a Worker, so if the retry still fails, the site owner would have to allow it. Nothing in this code can work around that.

---

## Strict mode: passing the W3C feed validator

The output of the proxy is meant to come back from <https://validator.w3.org/feed/> with **no errors and no warnings**. Besides the RFC checks above, these rules (ported from the validator's own source, so they match what it reports) are on by default:

| Rule | What the proxy does |
|---|---|
| **Self link** (`atom:link rel="self"`) | Always set to the URL the feed is served from (the proxy URL), added if the feed has none, extra `rel="self"` links removed. This is the only rule here that is not switched off by `RELAXED`. |
| **Channel image** | RSS `<image>` is removed unless its URL ends in `.gif`, `.jpg`, `.jpeg` or `.png` (e.g. `.webp` is dropped). |
| **Unrecognised namespaces** | Elements, attributes and `xmlns` declarations in namespaces the validator does not know are removed (e.g. WordPress `<site>`/`<post-id>`). **This includes Podcasting 2.0 (`podcast:`) and YouTube (`yt:`) tags.** Well-known ones (`itunes:`, `media:`, `content:`, `dc:`, `atom:`, `georss:`, …) are kept. |
| **HTML inside `description`, `content:encoded`, Atom `content type="html"`** | `<script>`, `<style>`, `<iframe>`, `<object>` and any element the validator does not accept are removed; `on…=` attributes and `javascript:` URLs are removed; `style="…"` keeps only the declarations the validator accepts (so `max-height` goes, `height` stays). Safe markup is left byte-for-byte. |

The HTML pass is a tag scanner meant to satisfy feed validators. It is **not** a substitute for sanitising HTML before you display it on a web page.

### Turning the content-removing rules off

Set the environment variable `RELAXED` to `1` (Pages: **Settings → Variables and Secrets**, then redeploy). Then the image, namespace and HTML rules are skipped and only RFC-level problems are fixed. Use this if you rely on `podcast:` tags or need article HTML untouched. The self link is still rewritten.

The generated `src/validator-data.js` holds the validator's allow-lists (HTML elements, CSS properties, namespaces). It comes from <https://github.com/w3c/feedvalidator> (`validators.py`, `base.py`); regenerate it from there if the validator changes.

---

## Conditional requests (ETag / Last-Modified)

Every successful response carries `ETag` and (when known) `Last-Modified`, and the proxy answers `If-None-Match` / `If-Modified-Since` with `304 Not Modified` and no body, so feed readers only download a feed when it changed.

| Header | Value |
|---|---|
| `Last-Modified` | The origin's own `Last-Modified`. If it sends none, the newest valid date inside the feed (`lastBuildDate`/`pubDate`, or Atom `updated`). Dates in the future are ignored. If there is no usable date the header is omitted rather than invented. |
| `ETag` | The origin's ETag, reflected as a **weak** tag with a version: `W/"up-<origin etag>-v2"`. It is weak because the proxy's bytes are the *cleaned* feed, not the origin's. If the origin sends no ETag, a hash of the cleaned output is used instead (`"<32 hex>"`). |

Because the origin's ETag is reflected, a reader's `If-None-Match` is **forwarded to the origin**. If the origin answers `304`, the proxy answers `304` immediately, without downloading, parsing or re-serialising the feed. `If-Modified-Since` and hash-based ETags are answered by the proxy itself (including from its own cache, without contacting the origin).

The `-v2` in the tag is `OUTPUT_VERSION` in `src/index.js`. **Bump it whenever you change what the sanitiser outputs**, so readers that hold an old tag fetch the feed again instead of getting a `304` for stale content.

---

## See what the sanitiser finds in a feed

The Worker logs and headers tell you *how many* things were fixed. To see *what*, run the same code locally on a saved copy of the feed:

```bash
npm install                                  # once
curl -L -o feed.xml https://example.com/feed
npm run check -- feed.xml                    # prints removed / repaired / warnings
npm run check -- feed.xml cleaned.xml        # also writes the cleaned feed
```

Example output:

```
Removed: 3
  - <pubDate> is not a valid RFC 822 date: "2026-12-10"
  - <link> is not a valid URI: "/rel"
  - <item> has neither a title nor a description
Warnings (not fixable, left as is): 2
  - channel has no <link> (required by RSS 2.0, cannot be invented)
```

In production, the same details are logged as JSON (Workers → **Observability** / Logs), one line per feed that needed changes.

Other commands: `npm run build` (create `dist/_worker.js`), `npm run dev` (local Worker), `npm test` (Node 20+).

---

## What it does

1. Fetches the URL (http/https only, redirects re-validated, 15 s timeout, 10 MB cap, private/loopback hosts refused).
2. Decodes the bytes (BOM → HTTP charset → XML declaration → UTF-8). Output is always UTF-8.
3. Parses leniently and writes strictly well-formed XML: bare `&`, HTML entities such as `&nbsp;`, illegal control characters, unclosed/mis-nested tags, unclosed `<item>`/`<entry>`, bad attributes, undeclared namespace prefixes (well-known ones such as `content:`, `dc:`, `itunes:`, `media:` are declared; unknown ones are removed). `DOCTYPE` is dropped.
4. Validates against the RFCs and removes only the offending piece:

| Where | Check | If invalid |
|---|---|---|
| RSS `pubDate`, `lastBuildDate` | RFC 822/5322 date (ranges, weekday matches date) | element removed |
| Atom `updated`, `published` | RFC 3339 (upper-case `T`/`Z`) | element removed |
| RSS `link`, `comments`, `docs`, `url`, enclosure/source `url` | RFC 3986 URI | spaces/non-ASCII are percent-encoded; otherwise removed |
| Atom `id` | absolute IRI | element removed |
| Atom `link href`, `uri`, `icon`, `logo` | RFC 3987 IRI reference | removed |
| RSS `author`, `managingEditor`, `webMaster`, Atom `email` | RFC 5322 address | element removed |
| `language`, `hreflang` | RFC 5646 tag | removed |
| `enclosure`, `link type` | RFC 6838 media type | enclosure removed / attribute removed |
| RSS item | needs a `title` or `description` | **item removed** |
| Atom entry | needs `id`, `title`, `updated` | **entry removed** |
| Duplicates of single-use elements | only the first is kept | later ones removed |

Elements from other namespaces (`content:encoded`, `dc:creator`, `media:content`, WordPress `<site>`/`<post-id>`, …) pass through untouched. A feed that is already valid comes out semantically identical (covered by a test using a WordPress feed). RSS 1.0 (RDF) and other XML dialects are only made well-formed. If the response is not a feed at all the proxy answers `422`.

## Behaviour worth knowing

- **Enclosure `length`** is required by RSS 2.0 but missing from most podcast feeds. It is set to `0` ("unknown") rather than deleting the enclosure. Change this in `sanitiseItem` in `src/sanitise.js` if you would rather remove them.
- **Relative links** (`/post/1`) are not valid URIs and are removed.
- **Errors:** `400` bad URL, `403` blocked host, `413` too large, `422` not a feed, `502` upstream failed.
- Responses are cached for 5 minutes.
- **CPU:** parsing and strict checks cost roughly 5–7 ms per 100 KB (about half that with `RELAXED=1`). The free plan allows 10 ms CPU per request, so large feeds need the Workers Paid plan.
- **Open proxy:** anyone who knows the URL can use it. Add a Cloudflare WAF rate-limiting rule if that matters.

## Layout

```
wrangler.toml        Worker config (Option B only; name must match the Cloudflare project)
dist/_worker.js      generated by `npm run build` (Option A / Pages); not committed
src/index.js         routing, safe upstream fetch, response
src/encoding.js      charset detection
src/xml.js           forgiving parser + strict serializer
src/rfc.js           RFC validators
src/sanitise.js      RSS / Atom rules, namespaces, self link
src/html.js          HTML/CSS cleaning for feed content (validator rules)
src/validator-data.js  generated allow-lists from the W3C validator
scripts/check.mjs    `npm run check` — show what would be changed
test/                node --test (+ a real-world WordPress fixture)
```
