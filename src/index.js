/**
 * cf-pastebin — a paste.rs-compatible pastebin on Cloudflare Workers.
 *
 *   POST   /            create paste (raw body)          -> 201 + url
 *   GET    /<id>        raw paste                        -> text/plain
 *   GET    /<id>.<ext>  md -> rendered HTML, code -> highlighted HTML,
 *                       format -> raw w/ content-type, else plain text
 *   DELETE /<id>        delete paste
 *   GET    /web         web form (paste.rs style)
 *   POST   /web         form submit -> 302 /<id>.<ext>
 *   POST   /mcp         MCP (streamable HTTP, JSON-RPC 2.0)
 */

import { marked } from "marked";

const MAX_BYTES = 393216; // 384 KiB, same as paste.rs web form
const ID_LEN = 5;
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const KV_PREFIX = "p:";
const SERVER_NAME = "cf-pastebin";
const SERVER_VERSION = "1.0.0";
const MCP_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const DEFAULT_MCP_PROTOCOL = "2025-06-18";

const MD_EXTS = new Set(["md", "mdown", "markdown", "mkd", "mdx"]);

const CODE_EXTS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "json", "jsonc", "json5",
  "py", "pyi", "rb", "go", "rs", "java", "kt", "kts", "swift", "scala", "groovy",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "php", "lua", "pl", "pm", "r",
  "dart", "ex", "exs", "erl", "hrl", "hs", "clj", "cljs", "fs", "fsx", "ml", "mli",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "vim",
  "sql", "html", "htm", "xhtml", "css", "scss", "sass", "less", "styl",
  "xml", "xsl", "xsd", "svg", "vue", "svelte", "graphql", "gql", "proto", "prisma",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "properties", "env", "dockerfile", "makefile",
  "tex", "latex", "bib", "sty", "cls", "diff", "patch", "asm", "s", "zig", "nim", "v",
  "awk", "sed", "jq", "tf", "hcl", "nix", "vb", "pas", "d", "cr", "rkt", "sol",
]);

const FORMAT_EXTS = {
  txt: "text/plain; charset=utf-8",
  text: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  ics: "text/calendar; charset=utf-8",
  vcf: "text/vcard; charset=utf-8",
  srt: "text/plain; charset=utf-8",
  vtt: "text/vtt; charset=utf-8",
};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, X-Delete-Token, X-Filename, Mcp-Protocol-Version, Mcp-Session-Id, Authorization",
  "Access-Control-Expose-Headers":
    "X-Paste-Id, X-Paste-Size, X-Paste-Raw-Url, X-Paste-Md-Url, Location",
  "Access-Control-Max-Age": "86400",
};

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function text(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS, ...headers },
  });
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS,
      ...headers,
    },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline' https://cdn.jsdelivr.net; script-src 'unsafe-inline' https://cdn.jsdelivr.net; img-src data: https:; base-uri 'none'; form-action 'self'",
    },
  });
}

function randomId() {
  const buf = new Uint8Array(ID_LEN);
  crypto.getRandomValues(buf);
  let out = "";
  for (const b of buf) out += ID_CHARS[b % ID_CHARS.length];
  return out;
}

function normalizeId(raw) {
  if (!raw || typeof raw !== "string") return null;
  const id = raw.toLowerCase();
  return /^[a-z0-9]{3,16}$/.test(id) ? id : null;
}

function normalizeExt(raw) {
  if (!raw || typeof raw !== "string") return "txt";
  const ext = raw.toLowerCase().replace(/^\./, "");
  return /^[a-z0-9+_-]{1,16}$/.test(ext) ? ext : "txt";
}

function baseUrl(request, env) {
  // PUBLIC_BASE_URL lets you pin links to your canonical domain (e.g. behind a
  // proxy, or when the worker is reached through *.workers.dev by mistake).
  // Otherwise the host is taken from the request, so a bound custom domain
  // (or preview URL) is reflected automatically.
  const override = env?.PUBLIC_BASE_URL || env?.BASE_URL;
  if (override) return String(override).trim().replace(/\/+$/, "");
  const u = new URL(request.url);
  return `${u.protocol}//${u.host}`;
}

function sanitizeUrl(href) {
  const h = String(href || "").trim();
  if (/^(https?:|mailto:|#|\/)/i.test(h)) return h;
  if (/^[a-z0-9.+-]+:/i.test(h)) return "#"; // javascript:, data:, vbscript: ...
  return h;
}

/* ------------------------------------------------------------------ */
/* storage                                                             */
/* ------------------------------------------------------------------ */

function kv(env) {
  const ns = env.PASTES || env.pastes || env.KV || env.kv;
  if (!ns) throw new Error("KV namespace binding PASTES is not configured");
  return ns;
}

async function loadPaste(env, id) {
  const raw = await kv(env).get(KV_PREFIX + id);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (!rec || typeof rec.content !== "string") return null;
    return rec;
  } catch {
    return null;
  }
}

async function savePaste(env, id, rec) {
  const opts = {
    metadata: { ext: rec.ext, created: rec.created, size: rec.size, filename: rec.filename || "" },
  };
  if (rec.ttl) opts.expirationTtl = rec.ttl;
  await kv(env).put(KV_PREFIX + id, JSON.stringify(rec), opts);
}

async function createPaste(env, { content, ext, ttl, deleteToken, filename }) {
  if (typeof content !== "string" || content.length === 0) {
    throw Object.assign(new Error("empty paste"), { status: 400 });
  }
  const size = new TextEncoder().encode(content).length;
  if (size > MAX_BYTES) {
    throw Object.assign(
      new Error(`paste too large: ${size} bytes (max ${MAX_BYTES} bytes)`),
      { status: 413 },
    );
  }
  if (ttl != null) {
    ttl = Number(ttl);
    if (!Number.isFinite(ttl) || ttl < 60) {
      throw Object.assign(new Error("ttl must be >= 60 seconds"), { status: 400 });
    }
    ttl = Math.floor(ttl);
  } else ttl = null;

  let id = randomId();
  for (let i = 0; i < 5; i++) {
    if (!(await kv(env).get(KV_PREFIX + id))) break;
    id = randomId();
  }
  const rec = {
    v: 1,
    id,
    content,
    ext: normalizeExt(ext),
    created: new Date().toISOString(),
    size,
    filename: filename ? String(filename).slice(0, 120) : undefined,
    deleteToken: deleteToken ? String(deleteToken).slice(0, 200) : undefined,
    ttl: ttl || undefined,
  };
  await savePaste(env, id, rec);
  return rec;
}

/* ------------------------------------------------------------------ */
/* markdown                                                            */
/* ------------------------------------------------------------------ */

let markedConfigured = false;
function ensureMarked() {
  if (markedConfigured) return;
  const renderer = new marked.Renderer();
  renderer.html = (token) => escapeHtml(token.text ?? token.raw ?? "");
  renderer.link = function (token) {
    const href = escapeHtml(sanitizeUrl(token.href));
    const inner = this.parser.parseInline(token.tokens || []);
    const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
    return `<a href="${href}"${title} rel="noopener noreferrer nofollow">${inner}</a>`;
  };
  renderer.image = (token) => {
    const src = escapeHtml(sanitizeUrl(token.href));
    return `<img src="${src}" alt="${escapeHtml(token.text || "")}" loading="lazy">`;
  };
  marked.use({ gfm: true, breaks: false, renderer });
  markedConfigured = true;
}

function renderMarkdown(md) {
  ensureMarked();
  return marked.parse(md, { async: false });
}

/* ------------------------------------------------------------------ */
/* pages                                                               */
/* ------------------------------------------------------------------ */

const PAGE_CSS = `
  html,body{padding:0;margin:0}
  body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1f2328;background:#fff}
  .container{margin:10px}
  .bar{display:flex;gap:12px;flex-wrap:wrap;align-items:center;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:8px 12px;border-bottom:1px solid #d0d7de;background:#f6f8fa}
  .bar a{color:#0969da;text-decoration:none}
  .bar a:hover{text-decoration:underline}
  .bar .meta{color:#6e7781}
  pre.code{margin:0;padding:16px;overflow:auto;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;tab-size:4}
  pre.code code{font-family:inherit}
  .markdown-body{box-sizing:border-box;max-width:900px;margin:0 auto;padding:24px 16px}
  .markdown-body pre{background:#f6f8fa;padding:12px;overflow:auto;border-radius:6px}
  .markdown-body code{background:#f6f8fa;padding:.2em .4em;border-radius:4px;font-size:90%}
  .markdown-body pre code{background:transparent;padding:0}
  .markdown-body table{border-collapse:collapse}
  .markdown-body th,.markdown-body td{border:1px solid #d0d7de;padding:6px 10px}
  .markdown-body blockquote{margin:0;padding:0 1em;color:#6e7781;border-left:.25em solid #d0d7de}
  .markdown-body img{max-width:100%}
`;

function pastePage({ title, bar, bodyHtml, extraHead = "", extraScript = "" }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="robots" content="noindex, nofollow">
<style>${PAGE_CSS}</style>
${extraHead}
</head>
<body>
<div class="bar">${bar}</div>
${bodyHtml}
${extraScript}
</body>
</html>`;
}

function pasteBar(base, rec, extra = "") {
  return `<a href="/">pastebin</a>
<span class="meta">id: ${escapeHtml(rec.id)}</span>
<span class="meta">${rec.size} bytes</span>
<span class="meta">${escapeHtml(rec.ext)}</span>
<span class="meta">${escapeHtml(rec.created)}</span>
<a href="${base}/${rec.id}">raw</a>
${MD_EXTS.has(rec.ext) ? `<a href="${base}/${rec.id}.md">rendered</a>` : ""}
${extra}`;
}

const HLJS_LANG = {
  js: "javascript", ts: "typescript", tsx: "typescript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", rb: "ruby", rs: "rust", kt: "kotlin", kts: "kotlin", cs: "csharp",
  sh: "bash", zsh: "bash", bash: "bash", ps1: "powershell", bat: "dos", cmd: "dos",
  yml: "yaml", htm: "xml", html: "xml", xhtml: "xml", svg: "xml", xml: "xml",
  toml: "ini", cfg: "ini", conf: "ini", dockerfile: "dockerfile", makefile: "makefile",
  tex: "latex", latex: "latex", bib: "latex", jsonc: "json", json5: "json",
  vue: "xml", svelte: "xml", graphql: "graphql", gql: "graphql", proto: "protobuf",
  txt: "plaintext", text: "plaintext", log: "plaintext", csv: "plaintext",
};

function renderCodePage(base, rec) {
  const lang = HLJS_LANG[rec.ext] || rec.ext;
  return pastePage({
    title: `${rec.id}.${rec.ext}`,
    bar: pasteBar(base, rec),
    extraHead: `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11/styles/github.min.css">`,
    bodyHtml: `<pre class="code"><code class="language-${escapeHtml(lang)}">${escapeHtml(rec.content)}</code></pre>`,
    extraScript: `<script src="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11/highlight.min.js"></script>
<script>try{hljs.highlightAll()}catch(e){}</script>`,
  });
}

function renderMarkdownPage(base, rec) {
  return pastePage({
    title: `${rec.id}.md`,
    bar: pasteBar(base, rec),
    extraHead: `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/github-markdown-css@5/github-markdown.min.css">`,
    bodyHtml: `<article class="markdown-body">${renderMarkdown(rec.content)}</article>`,
  });
}

function homePage(base) {
  const doc = `  ABOUT

      A simple pastebin on Cloudflare Workers, API-compatible with paste.rs.

      MCP for agents. Simple API. CLI. Web form. Markdown. Syntax highlighting.

      Web Form: ${base}/web

  MCP

      POST ${base}/mcp

          Streamable HTTP MCP endpoint (JSON-RPC 2.0, stateless, no auth).
          Tools: create_paste, read_paste, delete_paste, list_pastes
          Resources: paste://<id>   (template: paste://{id})

          Agent / client config:

              { "mcpServers": { "pastebin": { "type": "http", "url": "${base}/mcp" } } }

  API USAGE

      POST ${base}/[?ext=md][&ttl=3600]      create  -> 201 + raw url, then .md url
            X-Delete-Token: secret           restrict who can delete
            X-Filename: notes.md             metadata only
            empty body -> 400 | over ${MAX_BYTES} bytes (384 KiB) -> 413 | rate limited -> 429

              curl --data-binary @notes.md "${base}/?ext=md"
                -> ${base}/<id>              raw
                   ${base}/<id>.md           rendered
              echo "Hello, world." | curl --data-binary @- ${base}/

      GET ${base}/<id>                       raw text/plain
      GET ${base}/<id>.<ext>                 .md -> rendered HTML
                                             code ext -> highlighted HTML
                                             txt/csv/... -> matching Content-Type
                                             anything else -> unmodified text
      GET ${base}/raw/<id>                   alias for ${base}/<id>
      DELETE ${base}/<id>[?token=...]        delete (403 if the token is wrong)

              curl -X DELETE ${base}/<id>

      Shell helper (.bashrc / .bash_profile):

              paste() { local f=\${1:-/dev/stdin}; curl --data-binary @"$f" ${base}/; }
              paste notes.md   |   echo "hi" | paste
`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${SERVER_NAME}</title>
<meta name="description" content="a simple, no-frills, command-line driven pastebin on Cloudflare Workers">
<style>
  body{margin:0;background:#fff;color:#000}
  pre{margin:0;padding:16px;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap}
  a{color:#0969da}
</style>
</head>
<body><pre>${escapeHtml(doc)}</pre></body>
</html>`;
}

const FORM_EXTS = [
  "txt", "md", "markdown", "js", "ts", "jsx", "tsx", "json", "py", "rb", "go", "rs",
  "java", "c", "cpp", "h", "cs", "php", "sh", "bash", "sql", "html", "css", "scss",
  "xml", "yaml", "yml", "toml", "ini", "csv", "tsv", "log", "diff", "patch", "tex",
  "bib", "r", "lua", "perl", "swift", "kt", "dockerfile", "makefile",
];

function webFormPage() {
  const options = FORM_EXTS.map(
    (e) =>
      `<option${e === "txt" ? " selected" : ""} value="${e}">${e}</option>`,
  ).join("\n");
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>New Paste | ${SERVER_NAME}</title>
    <style type="text/css" media="screen">
      html, body, .container, form { padding: 0; height: 100%; }
      body { margin: 0; font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
      .container { margin: 10px; }
      .error { border: 2px solid red; margin-bottom: 10px; padding: 8px; }
      textarea { width: 100%; height: 75%; padding: 10px; box-sizing: border-box; margin-bottom: 10px; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
      input[type="submit"] { margin-top: 10px; padding: 5px; }
      a { color: #0969da; }
    </style>
  </head>
  <body>
    <div class="container">
      <p><a href="/">${SERVER_NAME}</a> - New paste</p>
      <form method="post" action="/web">
        <textarea name="content" required minlength="1" maxlength="${MAX_BYTES}" placeholder="Paste your code here..." cols="80" rows="30"></textarea>
        <br />
        <label for="ext">File Extension:</label>
        <select name="ext">
${options}
        </select>
        <br />
        <input type="submit" value="Paste!" />
      </form>
    </div>
  </body>
</html>`;
}

function errorPage(status, message) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${status}</title>
<style>body{margin:16px;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace}</style></head>
<body><h3>${status}</h3><pre>${escapeHtml(message)}</pre><p><a href="/">home</a></p></body></html>`;
}

/* ------------------------------------------------------------------ */
/* rate limiting (best effort, per isolate)                            */
/* ------------------------------------------------------------------ */

const buckets = new Map();

function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.start > windowMs) {
    b = { start: now, count: 0 };
    buckets.set(key, b);
  }
  b.count++;
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (now - v.start > windowMs) buckets.delete(k);
  }
  return b.count <= limit;
}

function clientIp(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0].trim() ||
    "local"
  );
}

/* ------------------------------------------------------------------ */
/* MCP                                                                 */
/* ------------------------------------------------------------------ */

const MCP_TOOLS = [
  {
    name: "create_paste",
    title: "Create paste",
    description:
      "Store text (markdown, code, notes, logs) and get back shareable URLs: a raw plain-text URL and, for markdown, a rendered HTML URL. Use this whenever you want to hand the user a link instead of a wall of text.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "The exact text to store (UTF-8)." },
        ext: {
          type: "string",
          description: "File extension that controls rendering: md/markdown (rendered HTML), js/py/json/... (highlighted HTML), txt (plain). Defaults to txt.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: 60,
          description: "Optional expiry in seconds (min 60). Omit for a permanent paste.",
        },
        delete_token: {
          type: "string",
          description: "Optional secret required later for deleting this paste.",
        },
        filename: { type: "string", description: "Optional original filename, metadata only." },
      },
      required: ["content"],
    },
  },
  {
    name: "read_paste",
    title: "Read paste",
    description:
      "Fetch a paste by id. format='raw' (default) returns the stored text; format='markdown' returns rendered HTML; format='info' returns metadata as JSON.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Paste id, e.g. 'kd8d0'." },
        format: {
          type: "string",
          enum: ["raw", "markdown", "info"],
          description: "Output format (default raw).",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_paste",
    title: "Delete paste",
    description: "Delete a paste by id. If the paste has a delete token, it must be supplied.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Paste id." },
        delete_token: { type: "string", description: "Delete token if the paste has one." },
      },
      required: ["id"],
    },
  },
  {
    name: "list_pastes",
    title: "List pastes",
    description:
      "List stored pastes with metadata: id, url, ext, size, created. Keys come back in lexicographic id order (KV has no time index); the returned page is sorted newest-first and paging uses the cursor.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max entries (default 20)." },
        cursor: { type: "string", description: "Pagination cursor from a previous call." },
      },
    },
  },
];

const MCP_INSTRUCTIONS = `cf-pastebin: a pastebin for sharing text.
Workflow: call create_paste with the text you want to share, then give the user the returned url.
Use ext='md' for markdown so the rendered URL (/<id>.md) is human friendly; the raw URL is always /<id>.
Read pastes with read_paste (raw text), delete with delete_paste.`;

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

async function callTool(name, args, env, base) {
  const a = args && typeof args === "object" ? args : {};
  switch (name) {
    case "create_paste": {
      const rec = await createPaste(env, {
        content: a.content,
        ext: a.ext,
        ttl: a.ttl_seconds,
        deleteToken: a.delete_token,
        filename: a.filename,
      });
      const out = {
        id: rec.id,
        url: `${base}/${rec.id}`,
        raw_url: `${base}/${rec.id}`,
        markdown_url: `${base}/${rec.id}.md`,
        ext: rec.ext,
        size: rec.size,
        created: rec.created,
      };
      if (rec.deleteToken) out.delete_token = rec.deleteToken;
      return { content: [{ type: "text", text: JSON.stringify(out) }] };
    }
    case "read_paste": {
      const id = normalizeId(a.id);
      if (!id) return toolError(`invalid paste id: ${a.id}`);
      const rec = await loadPaste(env, id);
      if (!rec) return toolError(`paste not found: ${id}`);
      const format = a.format || "raw";
      if (format === "info") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                id: rec.id,
                url: `${base}/${rec.id}`,
                markdown_url: `${base}/${rec.id}.md`,
                ext: rec.ext,
                size: rec.size,
                created: rec.created,
                filename: rec.filename || null,
                has_delete_token: Boolean(rec.deleteToken),
                ttl: rec.ttl || null,
              }),
            },
          ],
        };
      }
      if (format === "markdown") {
        return { content: [{ type: "text", text: renderMarkdown(rec.content) }] };
      }
      return { content: [{ type: "text", text: rec.content }] };
    }
    case "delete_paste": {
      const id = normalizeId(a.id);
      if (!id) return toolError(`invalid paste id: ${a.id}`);
      const rec = await loadPaste(env, id);
      if (!rec) return toolError(`paste not found: ${id}`);
      if (rec.deleteToken && rec.deleteToken !== a.delete_token) {
        return toolError("delete_token required or incorrect");
      }
      await kv(env).delete(KV_PREFIX + id);
      return { content: [{ type: "text", text: JSON.stringify({ deleted: true, id }) }] };
    }
    case "list_pastes": {
      const limit = Math.min(Math.max(Number(a.limit) || 20, 1), 100);
      const res = await kv(env).list({
        prefix: KV_PREFIX,
        limit,
        cursor: a.cursor || undefined,
      });
      const pastes = res.keys
        .map((k) => ({
          id: k.name.slice(KV_PREFIX.length),
          url: `${base}/${k.name.slice(KV_PREFIX.length)}`,
          ext: k.metadata?.ext || "txt",
          size: k.metadata?.size ?? null,
          created: k.metadata?.created || null,
          filename: k.metadata?.filename || null,
        }))
        .sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              pastes,
              cursor: res.cursor || null,
              list_complete: res.list_complete,
            }),
          },
        ],
      };
    }
    default:
      return toolError(`unknown tool: ${name}`);
  }
}

function toolError(msg) {
  return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
}

async function dispatchMcp(msg, env, base) {
  const { method, params } = msg;
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const protocolVersion = MCP_PROTOCOLS.includes(requested)
        ? requested
        : DEFAULT_MCP_PROTOCOL;
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
          logging: {},
        },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION, title: "CF Pastebin" },
        instructions: MCP_INSTRUCTIONS,
      });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
    case "notifications/roots/list_changed":
      return null;
    case "ping":
      return rpcResult(msg.id, {});
    case "logging/setLevel":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: MCP_TOOLS });
    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments || {};
      if (!name || !MCP_TOOLS.some((t) => t.name === name)) {
        return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
      }
      try {
        const result = await callTool(name, args, env, base);
        return rpcResult(msg.id, result);
      } catch (err) {
        const status = err?.status;
        if (status === 413) return rpcResult(msg.id, toolError(err.message));
        if (status === 400) return rpcResult(msg.id, toolError(err.message));
        return rpcResult(msg.id, toolError(err?.message || String(err)));
      }
    }
    case "resources/list": {
      const res = await kv(env).list({ prefix: KV_PREFIX, limit: 50 });
      return rpcResult(msg.id, {
        resources: res.keys.map((k) => {
          const id = k.name.slice(KV_PREFIX.length);
          return {
            uri: `paste://${id}`,
            name: `${id}.${k.metadata?.ext || "txt"}`,
            description: `Paste ${id} (${k.metadata?.size ?? "?"} bytes, created ${k.metadata?.created || "?"})`,
            mimeType: "text/plain",
          };
        }),
      });
    }
    case "resources/templates/list":
      return rpcResult(msg.id, {
        resourceTemplates: [
          {
            uriTemplate: "paste://{id}",
            name: "paste",
            title: "Paste by id",
            description: "Read a stored paste as plain text.",
            mimeType: "text/plain",
          },
        ],
      });
    case "resources/read": {
      const uri = String(params?.uri || "");
      const m = /^paste:\/\/([a-z0-9]{3,16})(?:\.([a-z0-9+_-]{1,16}))?$/i.exec(uri);
      if (!m) return rpcError(msg.id, -32602, `Unsupported resource uri: ${uri}`);
      const id = m[1].toLowerCase();
      const rec = await loadPaste(env, id);
      if (!rec) return rpcError(msg.id, -32002, `Resource not found: ${uri}`);
      const ext = (m[2] || "").toLowerCase();
      if (ext === "md" || ext === "markdown") {
        return rpcResult(msg.id, {
          contents: [
            { uri, mimeType: "text/html", text: renderMarkdown(rec.content) },
          ],
        });
      }
      return rpcResult(msg.id, {
        contents: [{ uri, mimeType: "text/plain", text: rec.content }],
      });
    }
    case "prompts/list":
      return rpcResult(msg.id, { prompts: [] });
    default:
      return rpcError(msg.id, -32601, `Method not found: ${method}`);
  }
}

async function handleMcp(request, env) {
  const base = baseUrl(request, env);
  const mcpHeaders = {
    ...CORS,
    "Mcp-Protocol-Version": DEFAULT_MCP_PROTOCOL,
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: mcpHeaders });
  if (request.method !== "POST") {
    return new Response("Method Not Allowed: use POST (JSON-RPC 2.0) on /mcp", {
      status: 405,
      headers: { Allow: "POST, OPTIONS", ...mcpHeaders },
    });
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json(rpcError(null, -32700, "Parse error"), 400, mcpHeaders);
  }
  const isBatch = Array.isArray(payload);
  const items = isBatch ? payload : [payload];
  if (items.length === 0) return json(rpcError(null, -32600, "Invalid Request"), 400, mcpHeaders);

  const responses = [];
  for (const msg of items) {
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
      if (msg && typeof msg === "object" && msg.id !== undefined) {
        responses.push(rpcError(msg.id, -32600, "Invalid Request"));
      }
      continue;
    }
    const isNotification = msg.id === undefined || msg.id === null;
    let out;
    try {
      out = await dispatchMcp(msg, env, base);
    } catch (err) {
      out = rpcError(msg.id ?? null, -32603, err?.message || "Internal error");
    }
    if (isNotification || out === null) continue;
    responses.push(out);
  }
  if (responses.length === 0) {
    return new Response(null, { status: 202, headers: mcpHeaders });
  }
  return json(isBatch ? responses : responses[0], 200, mcpHeaders);
}

/* ------------------------------------------------------------------ */
/* HTTP routes                                                         */
/* ------------------------------------------------------------------ */

async function handleCreate(request, env) {
  const url = new URL(request.url);
  const content = await request.text();
  const ext = url.searchParams.get("ext") || "txt";
  const ttl = url.searchParams.get("ttl");
  const deleteToken =
    request.headers.get("X-Delete-Token") || url.searchParams.get("delete_token") || undefined;
  const filename = request.headers.get("X-Filename") || undefined;
  const rec = await createPaste(env, { content, ext, ttl, deleteToken, filename });
  const base = baseUrl(request, env);
  const rawUrl = `${base}/${rec.id}`;
  const mdUrl = `${base}/${rec.id}.md`;
  return text(`${rawUrl}\n${mdUrl}\n`, 201, {
    "X-Paste-Id": rec.id,
    "X-Paste-Size": String(rec.size),
    "X-Paste-Raw-Url": rawUrl,
    "X-Paste-Md-Url": mdUrl,
    Location: rawUrl,
  });
}

async function handleDelete(request, env, id) {
  const rec = await loadPaste(env, id);
  if (!rec) return text("Not Found\n", 404);
  const url = new URL(request.url);
  const token =
    request.headers.get("X-Delete-Token") ||
    url.searchParams.get("token") ||
    undefined;
  if (rec.deleteToken && rec.deleteToken !== token) {
    return text("Forbidden: delete token required\n", 403);
  }
  await kv(env).delete(KV_PREFIX + id);
  return text("", 200);
}

async function handleGetPaste(request, env, id, ext) {
  const rec = await loadPaste(env, id);
  if (!rec) {
    if (ext && (ext === "md" || ext === "markdown" || MD_EXTS.has(ext))) {
      return html(errorPage(404, `Paste not found: ${id}`), 404);
    }
    return text("Not Found\n", 404);
  }
  const base = baseUrl(request, env);
  const cacheHeaders = { "Cache-Control": "public, max-age=60" };
  const e = (ext || "").toLowerCase();

  if (e === "raw") return text(rec.content, 200, cacheHeaders);
  if (MD_EXTS.has(e)) return html(renderMarkdownPage(base, rec), 200);
  if (CODE_EXTS.has(e)) return html(renderCodePage(base, rec), 200);
  if (FORMAT_EXTS[e]) {
    return new Response(rec.content, {
      status: 200,
      headers: {
        "Content-Type": FORMAT_EXTS[e],
        "X-Content-Type-Options": "nosniff",
        ...CORS,
        ...cacheHeaders,
      },
    });
  }
  if (e && e !== rec.ext) {
    // unknown extension: unmodified text
    return text(rec.content, 200, cacheHeaders);
  }
  return text(rec.content, 200, cacheHeaders);
}

async function handleWeb(request, env) {
  if (request.method === "GET") return html(webFormPage());
  if (request.method !== "POST") return text("Method Not Allowed\n", 405);
  const ct = request.headers.get("content-type") || "";
  let content = "";
  let ext = "txt";
  if (ct.includes("application/json")) {
    const body = await request.json().catch(() => ({}));
    content = body.content || "";
    ext = body.ext || "txt";
  } else {
    const form = await request.formData();
    content = String(form.get("content") || "");
    ext = String(form.get("ext") || "txt");
  }
  try {
    const rec = await createPaste(env, { content, ext });
    const target = ext && ext !== "txt" ? `/${rec.id}.${rec.ext}` : `/${rec.id}`;
    return new Response(null, { status: 303, headers: { Location: target } });
  } catch (err) {
    return html(errorPage(err.status || 500, err.message || "error"), err.status || 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;

      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

      // --- MCP -------------------------------------------------------
      if (path === "/mcp" || path === "/mcp/") return await handleMcp(request, env);

      // --- home / docs ----------------------------------------------
      if (path === "/" || path === "") {
        if (request.method === "GET") {
          const accept = request.headers.get("Accept") || "";
          if (accept.includes("text/html") || accept === "*/*" || accept === "") {
            return html(homePage(baseUrl(request, env)));
          }
          return text("cf-pastebin: see " + baseUrl(request, env) + "/\n");
        }
        if (request.method === "POST" || request.method === "PUT") {
          if (!rateLimit(`create:${clientIp(request)}`, 60, 60_000)) {
            return text("Too Many Requests\n", 429, { "Retry-After": "60" });
          }
          return await handleCreate(request, env);
        }
        return text("Method Not Allowed\n", 405, { Allow: "GET, POST, OPTIONS" });
      }

      // --- web form --------------------------------------------------
      if (path === "/web" || path === "/web/") return await handleWeb(request, env);

      // --- raw alias -------------------------------------------------
      if (path.startsWith("/raw/")) {
        const id = normalizeId(path.slice(5).replace(/\/$/, ""));
        if (!id) return text("Not Found\n", 404);
        if (request.method === "DELETE") return await handleDelete(request, env, id);
        if (request.method === "GET") {
          const rec = await loadPaste(env, id);
          if (!rec) return text("Not Found\n", 404);
          return text(rec.content, 200, { "Cache-Control": "public, max-age=60" });
        }
        return text("Method Not Allowed\n", 405, { Allow: "GET, DELETE, OPTIONS" });
      }

      // --- /<id>[.ext] -----------------------------------------------
      const seg = path.slice(1).replace(/\/$/, "");
      if (!seg || seg.includes("/")) return text("Not Found\n", 404);

      const dot = seg.indexOf(".");
      const rawId = dot === -1 ? seg : seg.slice(0, dot);
      const ext = dot === -1 ? "" : seg.slice(dot + 1);
      const id = normalizeId(rawId);
      if (!id) return text("Not Found\n", 404);

      if (request.method === "DELETE") {
        if (!rateLimit(`delete:${clientIp(request)}`, 120, 60_000)) {
          return text("Too Many Requests\n", 429, { "Retry-After": "60" });
        }
        return await handleDelete(request, env, id);
      }
      if (request.method === "GET" || request.method === "HEAD") {
        return await handleGetPaste(request, env, id, ext);
      }
      return text("Method Not Allowed\n", 405, { Allow: "GET, DELETE, OPTIONS" });
    } catch (err) {
      const status = err?.status || 500;
      if (status === 413) return text(err.message + "\n", 413);
      if (status === 400) return text(err.message + "\n", 400);
      return text(`Internal Server Error: ${err?.message || err}\n`, 500);
    }
  },
};
