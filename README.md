# RSS cleaner proxy

A Cloudflare Worker that fetches an RSS/Atom feed, removes anything that is not valid, and serves the result. Nothing else is changed. No runtime dependencies.

```
https://rssfeedproxy.pages.dev/p=https://example.com/feed.xml
```

The target may also be percent-encoded, and may carry its own query string (`/p=https://example.com/feed?a=1&b=2`).

---

## Deploy: GitHub repo → Cloudflare Workers (auto-deploy on push)

The code lives in **your GitHub repository**; **Cloudflare pulls it and builds/deploys it** every time you push. You never run a deploy command yourself.

### 1. Put the code in GitHub

Create an empty repository on GitHub, then from this folder:

```bash
git init
git add .
git commit -m "RSS cleaner proxy"
git branch -M main
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

`wrangler.toml` must be at the **root** of the repository (it already is).

### 2. Connect the repository to Cloudflare

1. Cloudflare dashboard → **Workers & Pages**.
2. **Create application** → **Get started** next to **Import a repository**.
3. Under **Git account**, choose GitHub. The first time, authorise the Cloudflare GitHub app and give it access to this repository.
4. Select the repository from the list.
5. Configure the project:
   - **Project name: `rss-proxy`**. This **must equal `name` in `wrangler.toml`**, otherwise the build fails. (If you want another name, change both.)
   - **Production branch:** `main`
   - **Build command:** leave empty (there is nothing to compile)
   - **Deploy command:** `npx wrangler deploy` (the default)
   - **Root directory / path:** `/`
6. Click **Save and Deploy**.

Cloudflare installs `wrangler` from `package.json`, runs the deploy command, and publishes the Worker. You'll get a preview URL like `https://rss-proxy.<your-subdomain>.workers.dev`.

### 3. Test it

```bash
curl -i "https://rss-proxy.<your-subdomain>.workers.dev/p=https://example.com/feed.xml"
```

You should see `200`, `Content-Type: application/rss+xml`, and the headers `X-Feed-Removed` / `X-Feed-Repaired`.

### 4. Use your own domain (e.g. `rssproxy.dev`)

The domain must be on Cloudflare (its DNS managed by Cloudflare). Either:

- **Dashboard:** open the Worker → **Settings** → **Domains & Routes** → **Add** → **Custom domain** → `rssproxy.dev`; or
- **In git:** uncomment the `routes` line in `wrangler.toml`, commit and push. (Doing it this way keeps the domain config in your repo.)

### 5. Updating

Commit and push to `main`. Cloudflare builds and deploys automatically; build logs are under the Worker's **Deployments** / **Builds** tab. Pushes to other branches create preview builds (if enabled in **Settings → Builds**).

### Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Build fails mentioning the Worker name | Dashboard project name ≠ `name` in `wrangler.toml`. Make them identical. |
| Build fails: nothing to build / no config | `wrangler.toml` is not at the repo root, or the repo is empty. Push the files, then push another commit. |
| `400 Usage: /p=...` | URL must look like `/p=https://…` |
| `403 That host is not allowed` | Private/loopback hosts are blocked on purpose. |
| `422 … not an RSS or Atom feed` | The upstream returned HTML or other non-feed content. |
| `502 Upstream returned HTTP 403/…` | The feed's server is blocking the request (some sites block cloud IPs or unknown clients). |
| Edge caching not happening | The Cache API only works on a custom domain, not `*.workers.dev`. |

Cloudflare's own docs for this flow: <https://developers.cloudflare.com/workers/ci-cd/builds/>. Dashboard labels move around occasionally; the steps above follow those docs.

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

Other commands: `npm run dev` (local Worker), `npm test` (Node 20+).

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
- **CPU:** parsing costs a few ms per 100 KB. The free plan allows 10 ms CPU per request, so large feeds need the Workers Paid plan.
- **Open proxy:** anyone who knows the URL can use it. Add a Cloudflare WAF rate-limiting rule if that matters.

## Layout

```
wrangler.toml        Worker config (name must match the Cloudflare project)
src/index.js         routing, safe upstream fetch, response
src/encoding.js      charset detection
src/xml.js           forgiving parser + strict serializer
src/rfc.js           RFC validators
src/sanitise.js      RSS / Atom rules
scripts/check.mjs    `npm run check` — show what would be changed
test/                node --test (+ a real-world WordPress fixture)
```
