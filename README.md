# cf-pastebin

paste.rs-compatible pastebin on Cloudflare Workers (KV storage), plus Markdown rendering, syntax highlighting and a streamable-HTTP MCP endpoint for agents.

- Live: **https://cf-pastebin.fabea.workers.dev**
- Web form: https://cf-pastebin.fabea.workers.dev/web
- MCP endpoint: `https://cf-pastebin.fabea.workers.dev/mcp`
- Discovery: `https://cf-pastebin.fabea.workers.dev/.well-known/mcp.json` | `https://cf-pastebin.fabea.workers.dev/llms.txt` | `https://cf-pastebin.fabea.workers.dev/health`

## API (same as paste.rs)

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/` | Content-negotiated: HTML docs (MCP-first), Markdown (`Accept: text/markdown`), or discovery JSON (`Accept: application/json`). Emits `Link: <.../mcp>; rel="mcp"`. |
| `POST` | `/` | Body = raw text. `201` with two lines: raw URL then `.md` URL (also in `X-Paste-Raw-Url`, `X-Paste-Md-Url`, `X-Paste-View-Url`, `Location` = raw). `413` if > 393216 bytes (384 KiB, fast-rejected via `Content-Length`), `400` if empty, `429` rate limited (60/min/IP). Optional: `?ext=md` (auto-inferred from `X-Filename` or `Content-Type` when omitted), `?ttl=3600` (min 60s), header `X-Delete-Token` (stored SHA-256 hashed), `X-Filename`. |
| `GET` | `/<id>` | Raw paste, `text/plain; charset=utf-8` (with `ETag` / `304 Not Modified`). |
| `GET` | `/<id>.md` | Rendered Markdown HTML (`md`/`mdown`/`markdown`/`mkd`/`mdx`), dark-mode aware, copy URL & `paste://<id>` buttons. Raw HTML in the source is escaped, unsafe URLs neutralized. |
| `GET` | `/<id>.<code-ext>` | Syntax-highlighted HTML (highlight.js light/dark CDN stylesheets). |
| `GET` | `/<id>.<format-ext>` | Raw with matching Content-Type (`txt`, `csv`, `tsv`, `log`, `ics`, `vcf`, `srt`, `vtt`). |
| `GET` | `/<id>.<other>` | Unmodified text. |
| `GET/HEAD` | `/raw/<id>` | Alias for raw (also supports `DELETE`). |
| `DELETE` | `/<id>` | Delete (rate limited). `403` if the paste was created with `X-Delete-Token` and the token is missing/wrong. |
| `GET/POST` | `/web` | paste.rs-style web form with optional filename, TTL, and delete token. POST → `303` to `/<id>.<ext>`. |
| `GET` | `/.well-known/mcp.json` | Machine-readable MCP discovery card. |
| `GET` | `/llms.txt` | Concise Markdown reference for agents/LLMs. |
| `GET` | `/health` | Health probe JSON. |
| `POST` | `/mcp` | MCP (JSON-RPC 2.0, stateless streamable HTTP). |

Deviation from paste.rs: oversized uploads return `413` instead of a `206` partial paste (no silent data loss).

### Examples

```bash
# paste a file
curl --data-binary @notes.md "https://cf-pastebin.fabea.workers.dev/?ext=md"
# -> https://cf-pastebin.fabea.workers.dev/<id>
#    https://cf-pastebin.fabea.workers.dev/<id>.md

# paste stdin
echo "Hello, world." | curl --data-binary @- https://cf-pastebin.fabea.workers.dev/

# delete
curl -X DELETE https://cf-pastebin.fabea.workers.dev/<id>

# shell helper
paste() { local f=${1:-/dev/stdin}; curl --data-binary @"$f" https://cf-pastebin.fabea.workers.dev/; }
```

## MCP

Stateless streamable HTTP at `/mcp` (POST JSON-RPC 2.0; batch supported; notifications → `202`). No auth.

Client config (Claude Desktop / Claude Code / Codex / any streamable-HTTP MCP client):

```json
{
  "mcpServers": {
    "pastebin": {
      "type": "http",
      "url": "https://cf-pastebin.fabea.workers.dev/mcp"
    }
  }
}
```

Tools (all with MCP `annotations`; structured JSON tools also expose `outputSchema` and `structuredContent`):

| Tool | Arguments | Returns |
|---|---|---|
| `create_paste` | `content` (req), `ext`, `ttl_seconds`, `delete_token`, `filename` | `{id, url, raw_url, markdown_url, view_url, resource_uri, ext, size, created, rev, has_delete_token, ...}` |
| `read_paste` | `id` (req), `format` = `raw` \| `markdown` \| `info`, optional `start_line`, `end_line` | raw text (optionally line-sliced) / rendered HTML / metadata JSON (with `line_count`) |
| `update_paste` | `id` (req), optional `content`, `ext`, `filename`, `ttl_seconds`, `delete_token` | updated paste metadata JSON (keeps same id/URL, increments `rev`) |
| `delete_paste` | `id` (req), `delete_token` | `{deleted: true, id}` |
| `list_pastes` | `limit` (1–100, default 20), `cursor`, optional `ext`, `query` | `{pastes: [{id, url, view_url, resource_uri, ext, size, created, updated, filename}], cursor, list_complete}` — sorted newest-first across up to 1,000 keys per KV list call |

Resources: `paste://{id}` (raw text) and `paste://{id}.md` (rendered HTML); `resources/list` returns the 50 newest pastes with `mimeType`, `size`, and `annotations.lastModified`.

Prompts: `share_markdown` and `inspect_paste`.

Also handled: `initialize`, `MCP-Protocol-Version` validation & echoing (`2024-11-05` .. `2025-11-25`), `notifications/*` (`202`), `ping`, `logging/setLevel`.

## Custom domain

Nothing to change in the code: every absolute URL (home page docs, `201` response body, `Location` header, rendered page bars, MCP `url`/`raw_url`/`markdown_url`, `list_pastes`) is built from the incoming request host, so it follows whatever domain the worker is served on.

Bind the domain either in the dashboard (Workers → cf-pastebin → Settings → Domains & Routes → Add custom domain) or in `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "paste.example.com", "custom_domain": true }]
```

then `npx wrangler deploy`.

If you need links pinned to one canonical origin regardless of how the worker is reached (proxies, `*.workers.dev`), set a var:

```jsonc
"vars": { "PUBLIC_BASE_URL": "https://paste.example.com" }
```

The override accepts `BASE_URL` as an alias, ignores a trailing slash, and falls back to the request host when unset.

Relative links (`/web`, `/`) inside forms are already host-agnostic.

## Layout

```
cf-pastebin/
├─ src/index.js        worker (routing, KV, markdown, pages, MCP)
├─ test/smoke.mjs      48 local assertions against an in-memory KV
├─ wrangler.jsonc      worker config + KV binding PASTES
└─ package.json
```

## Develop / deploy

```bash
npm install
npm test                 # local smoke tests, no Cloudflare account needed
npx wrangler dev         # local dev server
npx wrangler deploy      # deploy
```

KV namespace `PASTES` is already created and bound in `wrangler.jsonc`
(id `b88074244f3f40aea81ba9631f187bb8`). To use another account:

```bash
npx wrangler kv namespace create PASTES   # copy the id into wrangler.jsonc
npx wrangler deploy
```

## Notes

- Storage: one KV key per paste (`p:<id>`), value JSON `{v,id,content,ext,created,size,filename?,deleteToken?,ttl?}`; metadata (`ext`, `created`, `size`, `filename`) is stored as KV metadata for `list_pastes`.
- IDs: 5 chars of `[a-z0-9]`, retried on collision.
- Rate limiting is best-effort per isolate (create 60/min/IP, delete 120/min/IP).
- Pages are served with a strict CSP; raw HTML inside Markdown is escaped and unsafe URL schemes are replaced with `#`.
