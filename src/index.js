/**
 * cf-pastebin — an MCP-first, paste.rs-compatible pastebin on Cloudflare Workers.
 *
 *   POST   /                       create paste (raw body) -> 201 + raw & .md URLs
 *   GET    /                       content-negotiated docs (HTML / Markdown / JSON)
 *   GET    /llms.txt               compact LLM-readable reference
 *   GET    /.well-known/mcp.json   MCP server discovery card
 *   GET    /health                 liveness probe
 *   GET    /<id>                   raw paste -> text/plain (with ETag)
 *   GET    /<id>.<ext>             md -> rendered HTML, code -> highlighted HTML,
 *                                  format -> raw w/ content-type, else plain text
 *   GET    /raw/<id>               alias for raw
 *   DELETE /<id>                   delete paste (rate limited, token verified)
 *   GET/POST /web                  paste.rs-style web form (POST -> 303)
 *   POST   /mcp                    MCP (Streamable HTTP, JSON-RPC 2.0)
 */

import { marked } from "marked";

const MAX_BYTES = 393216; // 384 KiB, same as paste.rs web form
const MAX_MCP_BYTES = 1048576; // 1 MiB max JSON-RPC payload
const ID_LEN = 5;
const ID_MAX_LEN = 8;
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const ID_MAX_UNBIASED = Math.floor(256 / ID_CHARS.length) * ID_CHARS.length; // 252
const KV_PREFIX = "p:";
const KV_LIST_SCAN_LIMIT = 1000;
const SERVER_NAME = "cf-pastebin";
const SERVER_VERSION = "1.1.0";
const MCP_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const DEFAULT_MCP_PROTOCOL = "2025-11-25";
const FALLBACK_MCP_PROTOCOL = "2025-03-26";
const TOKEN_HASH_PREFIX = "cf-pastebin:del:";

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

const MIME_TO_EXT = {
  "text/markdown": "md",
  "text/x-markdown": "md",
  "application/json": "json",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/html": "html",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "application/xml": "xml",
  "text/xml": "xml",
  "text/yaml": "yaml",
  "application/x-yaml": "yaml",
  "text/calendar": "ics",
  "text/vcard": "vcf",
  "text/vtt": "vtt",
};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const textEncoder = new TextEncoder();

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, X-Delete-Token, X-Filename, MCP-Protocol-Version, Mcp-Session-Id, Authorization, If-None-Match",
  "Access-Control-Expose-Headers":
    "X-Paste-Id, X-Paste-Size, X-Paste-Raw-Url, X-Paste-Md-Url, X-Paste-View-Url, Location, ETag, Link, MCP-Protocol-Version",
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

function mcpLinkHeader(base, extra = "") {
  const mcp = `<${base}/mcp>; rel="mcp"`;
  return extra ? `${mcp}, ${extra}` : mcp;
}

function text(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...CORS,
      ...headers,
    },
  });
}

function markdownResp(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...CORS,
      ...headers,
    },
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

function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline' https://cdn.jsdelivr.net; script-src 'unsafe-inline' https://cdn.jsdelivr.net; img-src data: https:; base-uri 'none'; form-action 'self'",
      ...headers,
    },
  });
}

function randomId(len = ID_LEN) {
  let out = "";
  while (out.length < len) {
    const buf = new Uint8Array(Math.max(8, (len - out.length) * 2));
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < ID_MAX_UNBIASED) {
        out += ID_CHARS[b % ID_CHARS.length];
        if (out.length === len) break;
      }
    }
  }
  return out;
}

function normalizeId(raw) {
  if (!raw || typeof raw !== "string") return null;
  const id = raw.toLowerCase();
  return /^[a-z0-9]{3,16}$/.test(id) ? id : null;
}

function normalizeExt(raw) {
  if (!raw || typeof raw !== "string") return "txt";
  const ext = raw.toLowerCase().trim().replace(/^\./, "");
  return /^[a-z0-9+_-]{1,16}$/.test(ext) ? ext : "txt";
}

function inferExt({ explicitExt, filename, contentType }) {
  if (explicitExt != null && String(explicitExt).trim() !== "") {
    return normalizeExt(String(explicitExt));
  }
  if (filename) {
    const base = String(filename).split(/[\\/]/).pop() || "";
    const dot = base.lastIndexOf(".");
    if (dot > 0 && dot < base.length - 1) {
      return normalizeExt(base.slice(dot + 1));
    }
  }
  if (contentType) {
    const mime = String(contentType).split(";")[0].trim().toLowerCase();
    if (MIME_TO_EXT[mime]) return MIME_TO_EXT[mime];
  }
  return "txt";
}

function baseUrl(request, env) {
  const override = env?.PUBLIC_BASE_URL || env?.BASE_URL;
  if (override) return String(override).trim().replace(/\/+$/, "");
  const u = new URL(request.url);
  return `${u.protocol}//${u.host}`;
}

function sanitizeUrl(href) {
  const h = String(href || "").trim();
  if (/^(https?:|mailto:|#|\/)/i.test(h)) return h;
  if (/^[a-z0-9.+-]+:/i.test(h)) return "#";
  return h;
}

function viewUrl(base, id, ext) {
  if (MD_EXTS.has(ext) || CODE_EXTS.has(ext)) return `${base}/${id}.${ext}`;
  return `${base}/${id}`;
}

function resourceMimeType(ext) {
  if (MD_EXTS.has(ext)) return "text/markdown";
  if (FORMAT_EXTS[ext]) return FORMAT_EXTS[ext].split(";")[0];
  return "text/plain";
}

function countLines(str) {
  if (!str) return 0;
  let count = 1;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) === 10) count++;
  }
  return count;
}

function pasteInfo(rec, base, includeLineCount = false) {
  const info = {
    id: rec.id,
    url: `${base}/${rec.id}`,
    raw_url: `${base}/${rec.id}`,
    markdown_url: `${base}/${rec.id}.md`,
    view_url: viewUrl(base, rec.id, rec.ext),
    resource_uri: `paste://${rec.id}`,
    ext: rec.ext,
    size: rec.size,
    created: rec.created,
    updated: rec.updated || null,
    rev: rec.rev || 1,
    filename: rec.filename || null,
    has_delete_token: Boolean(rec.deleteTokenHash || rec.deleteToken),
    ttl_seconds: rec.ttl || null,
    expires_at: rec.expiresAt || null,
  };
  if (includeLineCount) info.line_count = countLines(rec.content);
  return info;
}

function makeEtag(rec, variant = "raw") {
  const stamp = rec.updated || rec.created || "";
  const rev = rec.rev || 1;
  return `W/"${rec.id}-${rev}-${rec.size}-${variant}-${stamp.replace(/[^0-9]/g, "").slice(0, 14)}"`;
}

function etagMatches(request, etag) {
  const inm = request.headers.get("If-None-Match");
  if (!inm) return false;
  if (inm.trim() === "*") return true;
  const target = etag.replace(/^W\//, "");
  return inm
    .split(",")
    .map((s) => s.trim().replace(/^W\//, ""))
    .includes(target);
}

function checkContentLength(request, maxBytes) {
  const raw = request.headers.get("Content-Length");
  if (!raw) return;
  const n = Number(raw);
  if (Number.isFinite(n) && n > maxBytes) {
    throw Object.assign(new Error(`payload too large: ${n} bytes (max ${maxBytes} bytes)`), {
      status: 413,
    });
  }
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return hex;
}

function timingSafeEqualStr(a, b) {
  const ab = textEncoder.encode(String(a || ""));
  const bb = textEncoder.encode(String(b || ""));
  const max = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < max; i++) {
    diff |= (ab[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

async function hashDeleteToken(token) {
  return sha256Hex(TOKEN_HASH_PREFIX + String(token));
}

async function verifyDeleteToken(rec, provided) {
  if (!rec.deleteTokenHash && !rec.deleteToken) return true;
  if (provided == null || provided === "") return false;
  const candidate = String(provided);
  if (rec.deleteTokenHash) {
    const candidateHash = await hashDeleteToken(candidate);
    return timingSafeEqualStr(rec.deleteTokenHash, candidateHash);
  }
  // Legacy plaintext record compatibility
  return timingSafeEqualStr(rec.deleteToken, candidate);
}

function normalizeTtl(ttl) {
  if (ttl == null || ttl === "") return null;
  const n = Number(ttl);
  if (!Number.isFinite(n) || n < 60) {
    throw Object.assign(new Error("ttl must be >= 60 seconds"), { status: 400 });
  }
  return Math.floor(n);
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
    if (!rec.id) rec.id = id;
    if (!rec.ext) rec.ext = "txt";
    return rec;
  } catch {
    return null;
  }
}

async function savePaste(env, id, rec) {
  const opts = {
    metadata: {
      ext: rec.ext,
      created: rec.created,
      updated: rec.updated || rec.created,
      size: rec.size,
      filename: rec.filename || "",
    },
  };
  if (rec.ttl) opts.expirationTtl = rec.ttl;
  await kv(env).put(KV_PREFIX + id, JSON.stringify(rec), opts);
}

async function allocateId(env) {
  for (let len = ID_LEN; len <= ID_MAX_LEN; len++) {
    const tries = len === ID_LEN ? 3 : 2;
    for (let i = 0; i < tries; i++) {
      const id = randomId(len);
      if (!(await kv(env).get(KV_PREFIX + id))) return id;
    }
  }
  throw Object.assign(new Error("could not allocate unique paste id"), { status: 503 });
}

async function createPaste(env, { content, ext, ttl, deleteToken, filename }) {
  if (typeof content !== "string" || content.length === 0) {
    throw Object.assign(new Error("empty paste"), { status: 400 });
  }
  const size = textEncoder.encode(content).length;
  if (size > MAX_BYTES) {
    throw Object.assign(
      new Error(`paste too large: ${size} bytes (max ${MAX_BYTES} bytes)`),
      { status: 413 },
    );
  }
  const validTtl = normalizeTtl(ttl);
  const id = await allocateId(env);
  const nowMs = Date.now();
  const created = new Date(nowMs).toISOString();
  const token = deleteToken ? String(deleteToken).slice(0, 200) : undefined;
  const rec = {
    v: 2,
    id,
    rev: 1,
    content,
    ext: normalizeExt(ext),
    created,
    size,
    filename: filename ? String(filename).slice(0, 120) : undefined,
    deleteTokenHash: token ? await hashDeleteToken(token) : undefined,
    ttl: validTtl || undefined,
    expiresAt: validTtl ? new Date(nowMs + validTtl * 1000).toISOString() : undefined,
  };
  await savePaste(env, id, rec);
  return { rec, deleteToken: token };
}

async function updatePaste(env, id, { content, ext, ttl, filename, deleteToken }) {
  const existing = await loadPaste(env, id);
  if (!existing) throw Object.assign(new Error(`paste not found: ${id}`), { status: 404 });
  if (!(await verifyDeleteToken(existing, deleteToken))) {
    throw Object.assign(new Error("delete_token required or incorrect"), { status: 403 });
  }

  const nextContent = content !== undefined ? content : existing.content;
  if (typeof nextContent !== "string" || nextContent.length === 0) {
    throw Object.assign(new Error("empty paste"), { status: 400 });
  }
  const size = textEncoder.encode(nextContent).length;
  if (size > MAX_BYTES) {
    throw Object.assign(
      new Error(`paste too large: ${size} bytes (max ${MAX_BYTES} bytes)`),
      { status: 413 },
    );
  }

  let nextTtl = existing.ttl || null;
  let nextExpiresAt = existing.expiresAt || undefined;
  const nowMs = Date.now();
  if (ttl !== undefined) {
    nextTtl = normalizeTtl(ttl);
    nextExpiresAt = nextTtl ? new Date(nowMs + nextTtl * 1000).toISOString() : undefined;
  } else if (nextTtl) {
    nextExpiresAt = new Date(nowMs + nextTtl * 1000).toISOString();
  }

  const rec = {
    ...existing,
    v: 2,
    id: existing.id,
    rev: (existing.rev || 1) + 1,
    content: nextContent,
    ext: ext !== undefined ? normalizeExt(ext) : existing.ext,
    updated: new Date(nowMs).toISOString(),
    size,
    filename:
      filename !== undefined ? (filename ? String(filename).slice(0, 120) : undefined) : existing.filename,
    ttl: nextTtl || undefined,
    expiresAt: nextExpiresAt,
  };
  await savePaste(env, id, rec);
  return rec;
}

async function listPastesSorted(env, { limit = 20, cursor, ext, query } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  let offset = 0;
  let kvCursor;
  if (cursor && typeof cursor === "string") {
    if (cursor.startsWith("off:")) {
      offset = Math.max(0, Number(cursor.slice(4)) || 0);
    } else {
      kvCursor = cursor;
    }
  }

  // Single KV list call up to 1000 keys gives true newest-first ordering across
  // up to 1000 pastes at the same KV cost as limit=20.
  const res = await kv(env).list({
    prefix: KV_PREFIX,
    limit: KV_LIST_SCAN_LIMIT,
    cursor: kvCursor || undefined,
  });

  const extFilter = ext ? normalizeExt(ext) : null;
  const q = query ? String(query).trim().toLowerCase() : "";

  let items = res.keys.map((k) => {
    const id = k.name.slice(KV_PREFIX.length);
    const meta = k.metadata || {};
    return {
      id,
      ext: meta.ext || "txt",
      size: meta.size ?? null,
      created: meta.created || null,
      updated: meta.updated || null,
      filename: meta.filename || null,
    };
  });

  if (extFilter) {
    items = items.filter((p) => p.ext === extFilter);
  }
  if (q) {
    items = items.filter(
      (p) =>
        p.id.toLowerCase().includes(q) ||
        (p.filename && p.filename.toLowerCase().includes(q)) ||
        p.ext.toLowerCase().includes(q),
    );
  }

  items.sort((a, b) => {
    const cmp = String(b.created || "").localeCompare(String(a.created || ""));
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });

  const page = items.slice(offset, offset + safeLimit);
  const hasMoreInWindow = offset + safeLimit < items.length;
  let nextCursor = null;
  let listComplete = true;
  if (hasMoreInWindow) {
    nextCursor = `off:${offset + safeLimit}`;
    listComplete = false;
  } else if (!res.list_complete && res.cursor) {
    nextCursor = res.cursor;
    listComplete = false;
  }

  return { items: page, cursor: nextCursor, listComplete, scanned: res.keys.length };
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
/* pages & discovery docs                                              */
/* ------------------------------------------------------------------ */

const PAGE_CSS = `
  :root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--muted:#59636e;--bar-bg:#f6f8fa;--border:#d0d7de;--link:#0969da;--code-bg:#f6f8fa;--btn-bg:#fff;--btn-hover:#f3f4f6}
  @media (prefers-color-scheme:dark){
    :root{--bg:#0d1117;--fg:#e6edf3;--muted:#8d96a0;--bar-bg:#161b22;--border:#30363d;--link:#58a6ff;--code-bg:#161b22;--btn-bg:#21262d;--btn-hover:#30363d}
  }
  html,body{padding:0;margin:0}
  body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:var(--fg);background:var(--bg)}
  .bar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:8px 12px;border-bottom:1px solid var(--border);background:var(--bar-bg)}
  .bar a{color:var(--link);text-decoration:none}
  .bar a:hover{text-decoration:underline}
  .bar .meta{color:var(--muted)}
  .bar .spacer{flex:1}
  .bar button.btn{font:inherit;color:var(--fg);background:var(--btn-bg);border:1px solid var(--border);border-radius:6px;padding:2px 8px;cursor:pointer}
  .bar button.btn:hover{background:var(--btn-hover)}
  pre.code{margin:0;padding:16px;overflow:auto;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;tab-size:4}
  pre.code code{font-family:inherit;background:transparent;padding:0}
  .markdown-body{box-sizing:border-box;max-width:900px;margin:0 auto;padding:24px 16px;background:var(--bg);color:var(--fg)}
  .markdown-body pre{background:var(--code-bg);padding:12px;overflow:auto;border-radius:6px}
  .markdown-body code{background:var(--code-bg);padding:.2em .4em;border-radius:4px;font-size:90%}
  .markdown-body pre code{background:transparent;padding:0}
  .markdown-body table{border-collapse:collapse}
  .markdown-body th,.markdown-body td{border:1px solid var(--border);padding:6px 10px}
  .markdown-body blockquote{margin:0;padding:0 1em;color:var(--muted);border-left:.25em solid var(--border)}
  .markdown-body img{max-width:100%}
`;

const COPY_SCRIPT = `<script>
document.addEventListener("click",async function(e){
  var b=e.target.closest("button[data-copy]");
  if(!b)return;
  var orig=b.textContent;
  try{
    await navigator.clipboard.writeText(b.getAttribute("data-copy"));
    b.textContent="copied";
  }catch(_){
    b.textContent="failed";
  }
  setTimeout(function(){b.textContent=orig},1200);
});
</script>`;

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
${COPY_SCRIPT}
${extraScript}
</body>
</html>`;
}

function pasteBar(base, rec) {
  const safeBase = escapeHtml(base);
  const safeId = escapeHtml(rec.id);
  const rawLink = `${safeBase}/${safeId}`;
  const mcpUri = `paste://${safeId}`;
  const metaParts = [
    `<span class="meta">id: ${safeId}</span>`,
    rec.filename ? `<span class="meta">${escapeHtml(rec.filename)}</span>` : "",
    `<span class="meta">${rec.size} bytes</span>`,
    `<span class="meta">${escapeHtml(rec.ext)}</span>`,
    `<span class="meta">${escapeHtml(rec.updated || rec.created)}${rec.updated ? " (edited)" : ""}</span>`,
  ].filter(Boolean);
  return `<a href="/">${SERVER_NAME}</a>
${metaParts.join("\n")}
<span class="spacer"></span>
<a href="${rawLink}">raw</a>
${MD_EXTS.has(rec.ext) ? `<a href="${safeBase}/${safeId}.md">rendered</a>` : ""}
<button type="button" class="btn" data-copy="${rawLink}">copy url</button>
<button type="button" class="btn" data-copy="${mcpUri}" title="MCP resource URI">copy ${mcpUri}</button>`;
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
  const title = rec.filename ? `${rec.filename} (${rec.id}.${rec.ext})` : `${rec.id}.${rec.ext}`;
  return pastePage({
    title,
    bar: pasteBar(base, rec),
    extraHead: `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11/styles/github.min.css" media="(prefers-color-scheme: light)">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11/styles/github-dark.min.css" media="(prefers-color-scheme: dark)">`,
    bodyHtml: `<pre class="code"><code class="language-${escapeHtml(lang)}">${escapeHtml(rec.content)}</code></pre>`,
    extraScript: `<script src="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11/highlight.min.js"></script>
<script>try{hljs.highlightAll()}catch(e){}</script>`,
  });
}

function renderMarkdownPage(base, rec) {
  const title = rec.filename ? `${rec.filename} (${rec.id}.md)` : `${rec.id}.md`;
  return pastePage({
    title,
    bar: pasteBar(base, rec),
    extraHead: `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/github-markdown-css@5/github-markdown.min.css">`,
    bodyHtml: `<article class="markdown-body">${renderMarkdown(rec.content)}</article>`,
  });
}

function serverDiscoveryCard(base) {
  return {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    description:
      "MCP-first, paste.rs-compatible pastebin on Cloudflare Workers with Markdown rendering, syntax highlighting, line slicing, and in-place updates.",
    mcp: {
      endpoint: `${base}/mcp`,
      transport: "streamable-http",
      stateless: true,
      auth: "none",
      protocolVersions: MCP_PROTOCOLS,
      defaultProtocolVersion: DEFAULT_MCP_PROTOCOL,
    },
    tools: MCP_TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description })),
    prompts: MCP_PROMPTS.map((p) => ({ name: p.name, title: p.title, description: p.description })),
    resourceTemplates: RESOURCE_TEMPLATES,
    endpoints: {
      home: `${base}/`,
      web: `${base}/web`,
      llms: `${base}/llms.txt`,
      health: `${base}/health`,
      create: `POST ${base}/[?ext=md][&ttl=3600]`,
      raw: `GET ${base}/<id>`,
      rendered: `GET ${base}/<id>.<ext>`,
      delete: `DELETE ${base}/<id>[?token=...]`,
    },
    limits: {
      maxBytes: MAX_BYTES,
      minTtlSeconds: 60,
      rateLimitCreatePerMin: 60,
      rateLimitDeletePerMin: 120,
    },
    configSnippet: {
      mcpServers: {
        pastebin: {
          type: "http",
          url: `${base}/mcp`,
        },
      },
    },
  };
}

function llmsTxt(base) {
  return `# ${SERVER_NAME} (${SERVER_VERSION})

> MCP-first, paste.rs-compatible pastebin on Cloudflare Workers.

## MCP Endpoint
- URL: ${base}/mcp
- Transport: Streamable HTTP (JSON-RPC 2.0, stateless, no auth)
- Discovery card: ${base}/.well-known/mcp.json
- Supported protocol versions: ${MCP_PROTOCOLS.join(", ")}

### Client Config
\`\`\`json
{ "mcpServers": { "pastebin": { "type": "http", "url": "${base}/mcp" } } }
\`\`\`

### Tools
- \`create_paste\` — store text (content, ext?, ttl_seconds?, delete_token?, filename?) -> returns id, url, raw_url, markdown_url, view_url, resource_uri
- \`read_paste\` — read paste by id (format: raw | markdown | info, optional start_line / end_line)
- \`update_paste\` — update content/ext/filename/ttl in place while preserving the URL (honors delete_token)
- \`delete_paste\` — delete paste by id (requires delete_token if protected)
- \`list_pastes\` — list newest-first with optional ext/query filter and cursor pagination

### Resources & Prompts
- Resources: \`paste://{id}\` (raw text), \`paste://{id}.md\` (rendered HTML)
- Prompts: \`share_markdown\`, \`inspect_paste\`

## HTTP API (paste.rs compatible)
- \`POST ${base}/[?ext=md][&ttl=3600]\` — body = raw text -> 201 with raw URL then .md URL
  - Headers: \`X-Delete-Token\`, \`X-Filename\` (auto-infers ext if \`?ext=\` omitted)
  - Limits: empty -> 400 | > ${MAX_BYTES} bytes (384 KiB) -> 413 | rate limit -> 429
- \`GET ${base}/<id>\` — raw text/plain (supports ETag / If-None-Match)
- \`GET ${base}/<id>.<ext>\` — md -> rendered HTML, code -> highlighted HTML, csv/tsv/txt/... -> matching Content-Type
- \`GET ${base}/raw/<id>\` — alias for raw (supports GET, HEAD, DELETE)
- \`DELETE ${base}/<id>[?token=...]\` — delete (403 if token missing/wrong)
- \`GET/POST ${base}/web\` — web form (POST -> 303 to paste)
- \`GET ${base}/health\` — JSON health check
`;
}

function homePage(base) {
  const safeBase = escapeHtml(base);
  const doc = `  ABOUT

      A simple pastebin on Cloudflare Workers, API-compatible with paste.rs.

      MCP-first for agents. Simple API. CLI. Web form. Markdown. Syntax highlighting.

      Web Form:  ${base}/web
      Discovery: ${base}/.well-known/mcp.json  |  ${base}/llms.txt

  MCP

      POST ${base}/mcp

          Streamable HTTP MCP endpoint (JSON-RPC 2.0, stateless, no auth).
          Tools:     create_paste, read_paste, update_paste, delete_paste, list_pastes
          Resources: paste://<id>  paste://<id>.md
          Prompts:   share_markdown, inspect_paste

          Agent / client config:

              { "mcpServers": { "pastebin": { "type": "http", "url": "${base}/mcp" } } }

  API USAGE

      POST ${base}/[?ext=md][&ttl=3600]      create  -> 201 + raw url, then .md url
            X-Delete-Token: secret               restrict who can update/delete
            X-Filename: notes.md                 metadata + auto ext inference
            empty body -> 400 | over ${MAX_BYTES} bytes (384 KiB) -> 413 | rate limited -> 429

              curl --data-binary @notes.md "${base}/?ext=md"
                -> ${base}/<id>              raw
                   ${base}/<id>.md           rendered
              echo "Hello, world." | curl --data-binary @- ${base}/

      GET ${base}/<id>                       raw text/plain (supports ETag)
      GET ${base}/<id>.<ext>                 .md -> rendered HTML
                                                 code ext -> highlighted HTML
                                                 txt/csv/... -> matching Content-Type
                                                 anything else -> unmodified text
      GET ${base}/raw/<id>                   alias for ${base}/<id>
      DELETE ${base}/<id>[?token=...]        delete (403 if the token is wrong)

              curl -X DELETE ${base}/<id>

      Content negotiation on GET /:
              Accept: application/json           discovery JSON
              Accept: text/markdown              Markdown docs

      Shell helper (.bashrc / .bash_profile):

              paste() { local f=\${1:-/dev/stdin}; curl --data-binary @"$f" ${base}/; }
              paste notes.md   |   echo "hi" | paste
`;
  const escaped = escapeHtml(doc)
    .replace(
      `${safeBase}/web`,
      `<a href="/web">${safeBase}/web</a>`,
    )
    .replace(
      `${safeBase}/.well-known/mcp.json`,
      `<a href="/.well-known/mcp.json">${safeBase}/.well-known/mcp.json</a>`,
    )
    .replace(
      `${safeBase}/llms.txt`,
      `<a href="/llms.txt">${safeBase}/llms.txt</a>`,
    );
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${SERVER_NAME}</title>
<meta name="description" content="MCP-first, paste.rs-compatible pastebin on Cloudflare Workers">
<style>
  :root{color-scheme:light dark;--bg:#fff;--fg:#111;--link:#0969da}
  @media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--link:#58a6ff}}
  body{margin:0;background:var(--bg);color:var(--fg)}
  pre{margin:0;padding:16px;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap}
  a{color:var(--link)}
</style>
</head>
<body><pre>${escaped}</pre></body>
</html>`;
}

const FORM_EXTS = [
  "txt", "md", "markdown", "js", "ts", "jsx", "tsx", "json", "py", "rb", "go", "rs",
  "java", "c", "cpp", "h", "cs", "php", "sh", "bash", "sql", "html", "css", "scss",
  "xml", "yaml", "yml", "toml", "ini", "csv", "tsv", "log", "diff", "patch", "tex",
  "bib", "r", "lua", "perl", "swift", "kt", "dockerfile", "makefile",
];

function webFormPage(base) {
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
    <style>
      :root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--muted:#59636e;--border:#d0d7de;--link:#0969da;--input-bg:#fff}
      @media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8d96a0;--border:#30363d;--link:#58a6ff;--input-bg:#161b22}}
      html,body,.container,form{padding:0;height:100%}
      body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
      .container{margin:12px;display:flex;flex-direction:column;gap:8px}
      form{display:flex;flex-direction:column;gap:10px}
      textarea{width:100%;flex:1;min-height:320px;padding:10px;box-sizing:border-box;background:var(--input-bg);color:var(--fg);border:1px solid var(--border);border-radius:6px;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
      .row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
      label{font-size:13px;color:var(--muted)}
      select,input[type="text"],input[type="number"],input[type="password"]{padding:5px 8px;background:var(--input-bg);color:var(--fg);border:1px solid var(--border);border-radius:6px;font:inherit}
      input[type="submit"]{padding:6px 16px;border-radius:6px;border:1px solid var(--border);background:var(--link);color:#fff;font-weight:600;cursor:pointer}
      .tip{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--muted);margin-bottom:8px}
      a{color:var(--link)}
    </style>
  </head>
  <body>
    <div class="container">
      <p style="margin:0"><a href="/">${SERVER_NAME}</a> - New paste</p>
      <form method="post" action="/web">
        <textarea name="content" required minlength="1" maxlength="${MAX_BYTES}" placeholder="Paste your text, markdown, or code here..." cols="80" rows="24"></textarea>
        <div class="row">
          <label for="ext">Ext:
            <select id="ext" name="ext">
${options}
            </select>
          </label>
          <label for="filename">Filename:
            <input id="filename" type="text" name="filename" placeholder="optional (e.g. notes.md)" maxlength="120" />
          </label>
          <label for="ttl">TTL (sec):
            <input id="ttl" type="number" name="ttl" min="60" placeholder="permanent" style="width:110px" />
          </label>
          <label for="delete_token">Delete token:
            <input id="delete_token" type="password" name="delete_token" placeholder="optional" maxlength="200" />
          </label>
          <input type="submit" value="Paste!" />
        </div>
        <div class="tip">MCP endpoint: ${escapeHtml(base)}/mcp &middot; <a href="/llms.txt">llms.txt</a> &middot; <a href="/.well-known/mcp.json">mcp.json</a></div>
      </form>
    </div>
  </body>
</html>`;
}

function errorPage(status, message) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${status}</title>
<style>
  :root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--link:#0969da}
  @media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--link:#58a6ff}}
  body{margin:16px;background:var(--bg);color:var(--fg);font:13px/1.5 ui-monospace,Menlo,Consolas,monospace}
  a{color:var(--link)}
</style></head>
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

const PASTE_INFO_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    url: { type: "string" },
    raw_url: { type: "string" },
    markdown_url: { type: "string" },
    view_url: { type: "string" },
    resource_uri: { type: "string" },
    ext: { type: "string" },
    size: { type: "integer" },
    created: { type: "string" },
    updated: { type: ["string", "null"] },
    rev: { type: "integer" },
    filename: { type: ["string", "null"] },
    has_delete_token: { type: "boolean" },
    ttl_seconds: { type: ["integer", "null"] },
    expires_at: { type: ["string", "null"] },
    delete_token: { type: "string" },
  },
  required: ["id", "url", "raw_url", "markdown_url", "view_url", "resource_uri", "ext", "size", "created"],
};

const MCP_TOOLS = [
  {
    name: "create_paste",
    title: "Create paste",
    description:
      "Store text (markdown, code, notes, logs) and return shareable URLs: a raw plain-text URL, a markdown-rendered URL, and a view URL. Use this whenever you want to hand the user a clean link instead of a wall of text.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "The exact UTF-8 text to store (max 384 KiB)." },
        ext: {
          type: "string",
          description:
            "File extension controlling rendering: md/markdown (rendered HTML), js/py/json/... (highlighted HTML), txt (plain). Auto-inferred from filename if omitted, otherwise defaults to txt.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: 60,
          description: "Optional expiry in seconds (min 60). Omit for a permanent paste.",
        },
        delete_token: {
          type: "string",
          description: "Optional secret required later for updating or deleting this paste (stored hashed).",
        },
        filename: { type: "string", description: "Optional original filename (metadata + ext inference)." },
      },
      required: ["content"],
    },
    outputSchema: PASTE_INFO_SCHEMA,
    annotations: {
      title: "Create paste",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "read_paste",
    title: "Read paste",
    description:
      "Fetch a paste by id. format='raw' (default) returns stored text (supports optional 1-based start_line/end_line slicing); format='markdown' returns rendered HTML; format='info' returns metadata JSON including line_count.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Paste id, e.g. 'kd8d0'." },
        format: {
          type: "string",
          enum: ["raw", "markdown", "info"],
          description: "Output format (default raw).",
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based starting line (only applies to format='raw').",
        },
        end_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based inclusive ending line (only applies to format='raw').",
        },
      },
      required: ["id"],
    },
    annotations: {
      title: "Read paste",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "update_paste",
    title: "Update paste",
    description:
      "Update an existing paste in place while keeping the same id and URL. Useful for revising drafts or reports without creating duplicate links. Requires delete_token if the paste is protected.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Paste id to update." },
        content: { type: "string", description: "Replacement UTF-8 text (optional if updating metadata only)." },
        ext: { type: "string", description: "Optional new file extension." },
        filename: { type: ["string", "null"], description: "Optional new filename (null clears it)." },
        ttl_seconds: {
          type: ["integer", "null"],
          minimum: 60,
          description: "Optional new TTL in seconds (min 60), or null to make permanent.",
        },
        delete_token: { type: "string", description: "Delete token if the paste is protected." },
      },
      required: ["id"],
    },
    outputSchema: PASTE_INFO_SCHEMA,
    annotations: {
      title: "Update paste",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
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
    outputSchema: {
      type: "object",
      properties: {
        deleted: { type: "boolean" },
        id: { type: "string" },
      },
      required: ["deleted", "id"],
    },
    annotations: {
      title: "Delete paste",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "list_pastes",
    title: "List pastes",
    description:
      "List stored pastes newest-first with metadata (id, url, view_url, ext, size, created, updated, filename). Supports optional ext and query filters plus cursor pagination.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max entries (default 20)." },
        cursor: { type: "string", description: "Pagination cursor from a previous call." },
        ext: { type: "string", description: "Optional extension filter (e.g. 'md', 'js')." },
        query: { type: "string", description: "Optional case-insensitive filter matching id, filename, or ext." },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        pastes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              url: { type: "string" },
              view_url: { type: "string" },
              resource_uri: { type: "string" },
              ext: { type: "string" },
              size: { type: ["integer", "null"] },
              created: { type: ["string", "null"] },
              updated: { type: ["string", "null"] },
              filename: { type: ["string", "null"] },
            },
            required: ["id", "url", "ext"],
          },
        },
        cursor: { type: ["string", "null"] },
        list_complete: { type: "boolean" },
      },
      required: ["pastes", "list_complete"],
    },
    annotations: {
      title: "List pastes",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: "paste://{id}",
    name: "paste",
    title: "Paste by id (raw)",
    description: "Read a stored paste as raw text.",
    mimeType: "text/plain",
  },
  {
    uriTemplate: "paste://{id}.md",
    name: "paste-markdown",
    title: "Paste by id (rendered HTML)",
    description: "Read a stored paste rendered as sanitized Markdown HTML.",
    mimeType: "text/html",
  },
];

const MCP_PROMPTS = [
  {
    name: "share_markdown",
    title: "Share as Markdown paste",
    description: "Publish a clean Markdown document and return its rendered and raw URLs.",
    arguments: [
      { name: "title", description: "Document title.", required: true },
      { name: "content", description: "Body content in Markdown.", required: true },
      { name: "ttl_seconds", description: "Optional expiry in seconds (min 60).", required: false },
    ],
  },
  {
    name: "inspect_paste",
    title: "Inspect a paste",
    description: "Fetch metadata and content for a paste id and summarize its contents.",
    arguments: [
      { name: "id", description: "Paste id (e.g. 'kd8d0').", required: true },
    ],
  },
];

const MCP_INSTRUCTIONS = `cf-pastebin: an MCP-first pastebin for sharing text.
- Create: call create_paste (use ext='md' for rendered reports/notes) and share view_url (human) or raw_url (plain).
- Revise: prefer update_paste over creating duplicate pastes when editing an existing draft.
- Read: call read_paste with format='info' or start_line/end_line for large pastes, or read resources paste://<id>.
- Browse: call list_pastes with optional ext/query filters (sorted newest-first).`;

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}
function toolJson(obj) {
  return {
    content: [{ type: "text", text: JSON.stringify(obj) }],
    structuredContent: obj,
  };
}
function toolError(msg) {
  return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
}

function sliceLines(content, startLine, endLine) {
  const lines = content.split("\n");
  const start = startLine != null ? Math.max(1, Math.floor(Number(startLine) || 1)) : 1;
  const end = endLine != null ? Math.min(lines.length, Math.floor(Number(endLine) || lines.length)) : lines.length;
  if (start > end) return "";
  return lines.slice(start - 1, end).join("\n");
}

async function callTool(name, args, env, base, ip) {
  const a = args && typeof args === "object" ? args : {};
  switch (name) {
    case "create_paste": {
      if (!rateLimit(`create:${ip}`, 60, 60_000)) {
        return toolError("rate limit exceeded (max 60 creates/min)");
      }
      const ext = inferExt({ explicitExt: a.ext, filename: a.filename });
      const { rec, deleteToken } = await createPaste(env, {
        content: a.content,
        ext,
        ttl: a.ttl_seconds,
        deleteToken: a.delete_token,
        filename: a.filename,
      });
      const out = pasteInfo(rec, base, false);
      if (deleteToken) out.delete_token = deleteToken;
      return toolJson(out);
    }
    case "read_paste": {
      const id = normalizeId(a.id);
      if (!id) return toolError(`invalid paste id: ${a.id}`);
      const rec = await loadPaste(env, id);
      if (!rec) return toolError(`paste not found: ${id}`);
      const format = a.format || "raw";
      if (format === "info") {
        return toolJson(pasteInfo(rec, base, true));
      }
      if (format === "markdown") {
        return { content: [{ type: "text", text: renderMarkdown(rec.content) }] };
      }
      if (a.start_line !== undefined || a.end_line !== undefined) {
        return { content: [{ type: "text", text: sliceLines(rec.content, a.start_line, a.end_line) }] };
      }
      return { content: [{ type: "text", text: rec.content }] };
    }
    case "update_paste": {
      if (!rateLimit(`create:${ip}`, 60, 60_000)) {
        return toolError("rate limit exceeded");
      }
      const id = normalizeId(a.id);
      if (!id) return toolError(`invalid paste id: ${a.id}`);
      const rec = await updatePaste(env, id, {
        content: a.content,
        ext: a.ext,
        ttl: a.ttl_seconds,
        filename: a.filename,
        deleteToken: a.delete_token,
      });
      return toolJson(pasteInfo(rec, base, false));
    }
    case "delete_paste": {
      if (!rateLimit(`delete:${ip}`, 120, 60_000)) {
        return toolError("rate limit exceeded (max 120 deletes/min)");
      }
      const id = normalizeId(a.id);
      if (!id) return toolError(`invalid paste id: ${a.id}`);
      const rec = await loadPaste(env, id);
      if (!rec) return toolError(`paste not found: ${id}`);
      if (!(await verifyDeleteToken(rec, a.delete_token))) {
        return toolError("delete_token required or incorrect");
      }
      await kv(env).delete(KV_PREFIX + id);
      return toolJson({ deleted: true, id });
    }
    case "list_pastes": {
      const { items, cursor, listComplete } = await listPastesSorted(env, {
        limit: a.limit,
        cursor: a.cursor,
        ext: a.ext,
        query: a.query,
      });
      const pastes = items.map((p) => ({
        ...p,
        url: `${base}/${p.id}`,
        view_url: viewUrl(base, p.id, p.ext),
        resource_uri: `paste://${p.id}`,
      }));
      return toolJson({ pastes, cursor, list_complete: listComplete });
    }
    default:
      return toolError(`unknown tool: ${name}`);
  }
}

async function dispatchMcp(msg, env, base, ip) {
  const { method, params } = msg;
  if (method.startsWith("notifications/")) return null;

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const protocolVersion = MCP_PROTOCOLS.includes(requested)
        ? requested
        : DEFAULT_MCP_PROTOCOL;
      return {
        negotiatedVersion: protocolVersion,
        response: rpcResult(msg.id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
            logging: {},
          },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION, title: "CF Pastebin" },
          instructions: MCP_INSTRUCTIONS,
        }),
      };
    }
    case "ping":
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
        const result = await callTool(name, args, env, base, ip);
        return rpcResult(msg.id, result);
      } catch (err) {
        return rpcResult(msg.id, toolError(err?.message || String(err)));
      }
    }
    case "resources/list": {
      const { items, cursor, listComplete } = await listPastesSorted(env, {
        limit: 50,
        cursor: params?.cursor,
      });
      return rpcResult(msg.id, {
        resources: items.map((p) => ({
          uri: `paste://${p.id}`,
          name: `${p.id}.${p.ext}`,
          title: p.filename || `${p.id}.${p.ext}`,
          description: `Paste ${p.id} (${p.size ?? "?"} bytes, created ${p.created || "?"})`,
          mimeType: resourceMimeType(p.ext),
          ...(p.size != null ? { size: p.size } : {}),
          ...(p.updated || p.created
            ? { annotations: { lastModified: p.updated || p.created } }
            : {}),
        })),
        ...(!listComplete && cursor ? { nextCursor: cursor } : {}),
      });
    }
    case "resources/templates/list":
      return rpcResult(msg.id, { resourceTemplates: RESOURCE_TEMPLATES });
    case "resources/read": {
      const uri = String(params?.uri || "");
      const m = /^paste:\/\/([a-z0-9]{3,16})(?:\.([a-z0-9+_-]{1,16}))?$/i.exec(uri);
      if (!m) return rpcError(msg.id, -32602, `Unsupported resource uri: ${uri}`);
      const id = m[1].toLowerCase();
      const rec = await loadPaste(env, id);
      if (!rec) return rpcError(msg.id, -32002, `Resource not found: ${uri}`);
      const ext = (m[2] || "").toLowerCase();
      if (MD_EXTS.has(ext)) {
        return rpcResult(msg.id, {
          contents: [{ uri, mimeType: "text/html", text: renderMarkdown(rec.content) }],
        });
      }
      return rpcResult(msg.id, {
        contents: [{ uri, mimeType: resourceMimeType(ext || rec.ext), text: rec.content }],
      });
    }
    case "prompts/list":
      return rpcResult(msg.id, { prompts: MCP_PROMPTS });
    case "prompts/get": {
      const name = params?.name;
      const args = params?.arguments || {};
      if (name === "share_markdown") {
        if (!args.title || !args.content) {
          return rpcError(msg.id, -32602, "share_markdown requires title and content arguments");
        }
        const ttlNote = args.ttl_seconds ? ` with ttl_seconds=${Number(args.ttl_seconds)}` : "";
        return rpcResult(msg.id, {
          description: `Publish "${args.title}" as a rendered Markdown paste.`,
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Call create_paste with ext="md"${ttlNote} and filename="${String(args.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "note"}.md" for the following content, then reply with the rendered markdown_url and raw_url:\n\n# ${args.title}\n\n${args.content}`,
              },
            },
          ],
        });
      }
      if (name === "inspect_paste") {
        if (!args.id) {
          return rpcError(msg.id, -32602, "inspect_paste requires id argument");
        }
        return rpcResult(msg.id, {
          description: `Inspect paste ${args.id}.`,
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Call read_paste with id="${args.id}" and format="info" first, then read its content (using start_line/end_line if large) and provide a concise summary.`,
              },
            },
          ],
        });
      }
      return rpcError(msg.id, -32602, `Unknown prompt: ${name}`);
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${method}`);
  }
}

async function handleMcp(request, env) {
  const base = baseUrl(request, env);
  const reqProto =
    request.headers.get("MCP-Protocol-Version") || request.headers.get("Mcp-Protocol-Version");

  if (reqProto && !MCP_PROTOCOLS.includes(reqProto)) {
    return json(
      rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${reqProto}. Supported: ${MCP_PROTOCOLS.join(", ")}`),
      400,
      { ...CORS, "MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL },
    );
  }

  let activeProtocol = reqProto || FALLBACK_MCP_PROTOCOL;
  const makeHeaders = (proto) => ({
    ...CORS,
    "MCP-Protocol-Version": proto,
    Link: mcpLinkHeader(base),
  });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: makeHeaders(reqProto || DEFAULT_MCP_PROTOCOL) });
  }
  if (request.method !== "POST") {
    return new Response(
      `Method Not Allowed: use POST (JSON-RPC 2.0) on /mcp. Discovery: ${base}/.well-known/mcp.json\n`,
      {
        status: 405,
        headers: { Allow: "POST, OPTIONS", ...makeHeaders(reqProto || DEFAULT_MCP_PROTOCOL) },
      },
    );
  }

  try {
    checkContentLength(request, MAX_MCP_BYTES);
  } catch (err) {
    return json(rpcError(null, -32600, err.message), 413, makeHeaders(activeProtocol));
  }

  const rawBody = await request.text();
  if (textEncoder.encode(rawBody).length > MAX_MCP_BYTES) {
    return json(
      rpcError(null, -32600, `MCP request exceeds max size (${MAX_MCP_BYTES} bytes)`),
      413,
      makeHeaders(activeProtocol),
    );
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json(rpcError(null, -32700, "Parse error"), 400, makeHeaders(activeProtocol));
  }

  const isBatch = Array.isArray(payload);
  const items = isBatch ? payload : [payload];
  if (items.length === 0) {
    return json(rpcError(null, -32600, "Invalid Request"), 400, makeHeaders(activeProtocol));
  }

  const ip = clientIp(request);
  const responses = [];
  for (const msg of items) {
    if (
      !msg ||
      typeof msg !== "object" ||
      typeof msg.method !== "string" ||
      (msg.jsonrpc !== undefined && msg.jsonrpc !== "2.0")
    ) {
      if (msg && typeof msg === "object" && msg.id !== undefined) {
        responses.push(rpcError(msg.id, -32600, "Invalid Request"));
      }
      continue;
    }
    const isNotification = msg.id === undefined || msg.id === null;
    let out;
    try {
      const dispatched = await dispatchMcp(msg, env, base, ip);
      if (dispatched && dispatched.negotiatedVersion) {
        activeProtocol = dispatched.negotiatedVersion;
        out = dispatched.response;
      } else {
        out = dispatched;
      }
    } catch (err) {
      out = rpcError(msg.id ?? null, -32603, err?.message || "Internal error");
    }
    if (isNotification || out === null) continue;
    responses.push(out);
  }

  if (responses.length === 0) {
    return new Response(null, { status: 202, headers: makeHeaders(activeProtocol) });
  }
  return json(isBatch ? responses : responses[0], 200, makeHeaders(activeProtocol));
}

/* ------------------------------------------------------------------ */
/* HTTP routes                                                         */
/* ------------------------------------------------------------------ */

async function handleCreate(request, env) {
  checkContentLength(request, MAX_BYTES);
  const url = new URL(request.url);
  const content = await request.text();
  const filename = request.headers.get("X-Filename") || undefined;
  const ext = inferExt({
    explicitExt: url.searchParams.get("ext"),
    filename,
    contentType: request.headers.get("Content-Type"),
  });
  const ttl = url.searchParams.get("ttl");
  const deleteToken =
    request.headers.get("X-Delete-Token") || url.searchParams.get("delete_token") || undefined;
  const { rec } = await createPaste(env, { content, ext, ttl, deleteToken, filename });
  const base = baseUrl(request, env);
  const rawUrl = `${base}/${rec.id}`;
  const mdUrl = `${base}/${rec.id}.md`;
  const vUrl = viewUrl(base, rec.id, rec.ext);
  return text(`${rawUrl}\n${mdUrl}\n`, 201, {
    "X-Paste-Id": rec.id,
    "X-Paste-Size": String(rec.size),
    "X-Paste-Raw-Url": rawUrl,
    "X-Paste-Md-Url": mdUrl,
    "X-Paste-View-Url": vUrl,
    Location: rawUrl,
    Link: mcpLinkHeader(base),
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
  if (!(await verifyDeleteToken(rec, token))) {
    return text("Forbidden: delete token required\n", 403);
  }
  await kv(env).delete(KV_PREFIX + id);
  return text("", 200);
}

function respondWithEtag(request, etag, cacheHeaders, makeResponse) {
  if (etagMatches(request, etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, ...cacheHeaders, ...CORS } });
  }
  return makeResponse();
}

async function handleGetPaste(request, env, id, ext) {
  const rec = await loadPaste(env, id);
  if (!rec) {
    if (ext && MD_EXTS.has(ext.toLowerCase())) {
      return html(errorPage(404, `Paste not found: ${id}`), 404);
    }
    return text("Not Found\n", 404);
  }
  const base = baseUrl(request, env);
  const e = (ext || "").toLowerCase();
  const variant = e || "raw";
  const etag = makeEtag(rec, variant);
  const baseHeaders = {
    "Cache-Control": "public, max-age=60",
    ETag: etag,
    Link: mcpLinkHeader(base, `<${base}/${rec.id}>; rel="alternate"; type="text/plain"`),
  };

  return respondWithEtag(request, etag, { "Cache-Control": "public, max-age=60" }, () => {
    if (e === "raw") return text(rec.content, 200, baseHeaders);
    if (MD_EXTS.has(e)) return html(renderMarkdownPage(base, rec), 200, baseHeaders);
    if (CODE_EXTS.has(e)) return html(renderCodePage(base, rec), 200, baseHeaders);
    if (FORMAT_EXTS[e]) {
      return new Response(rec.content, {
        status: 200,
        headers: {
          "Content-Type": FORMAT_EXTS[e],
          "X-Content-Type-Options": "nosniff",
          ...CORS,
          ...baseHeaders,
        },
      });
    }
    return text(rec.content, 200, baseHeaders);
  });
}

async function handleWeb(request, env) {
  const base = baseUrl(request, env);
  if (request.method === "GET" || request.method === "HEAD") {
    return html(webFormPage(base), 200, { Link: mcpLinkHeader(base) });
  }
  if (request.method !== "POST") return text("Method Not Allowed\n", 405, { Allow: "GET, HEAD, POST, OPTIONS" });
  if (!rateLimit(`create:${clientIp(request)}`, 60, 60_000)) {
    return html(errorPage(429, "Too Many Requests"), 429, { "Retry-After": "60" });
  }
  const ct = request.headers.get("content-type") || "";
  let content = "";
  let ext;
  let filename;
  let ttl;
  let deleteToken;
  if (ct.includes("application/json")) {
    const body = await request.json().catch(() => ({}));
    content = body.content || "";
    ext = body.ext;
    filename = body.filename || undefined;
    ttl = body.ttl ?? body.ttl_seconds;
    deleteToken = body.delete_token || undefined;
  } else {
    const form = await request.formData();
    content = String(form.get("content") || "");
    ext = form.get("ext") ? String(form.get("ext")) : undefined;
    filename = form.get("filename") ? String(form.get("filename")) : undefined;
    ttl = form.get("ttl") ? String(form.get("ttl")) : undefined;
    deleteToken = form.get("delete_token") ? String(form.get("delete_token")) : undefined;
  }
  try {
    const resolvedExt = inferExt({ explicitExt: ext, filename });
    const { rec } = await createPaste(env, { content, ext: resolvedExt, ttl, filename, deleteToken });
    const target = rec.ext !== "txt" ? `/${rec.id}.${rec.ext}` : `/${rec.id}`;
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

      // --- Discovery & health ---------------------------------------
      if (path === "/.well-known/mcp.json" || path === "/.well-known/mcp") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return text("Method Not Allowed\n", 405, { Allow: "GET, HEAD, OPTIONS" });
        }
        const base = baseUrl(request, env);
        return json(serverDiscoveryCard(base), 200, {
          "Cache-Control": "public, max-age=300",
          Link: mcpLinkHeader(base),
        });
      }

      if (path === "/llms.txt") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return text("Method Not Allowed\n", 405, { Allow: "GET, HEAD, OPTIONS" });
        }
        const base = baseUrl(request, env);
        return markdownResp(llmsTxt(base), 200, {
          "Cache-Control": "public, max-age=300",
          Link: mcpLinkHeader(base),
        });
      }

      if (path === "/health" || path === "/healthz") {
        const base = baseUrl(request, env);
        return json({ ok: true, service: SERVER_NAME, version: SERVER_VERSION, mcp: `${base}/mcp` });
      }

      // --- home / docs ----------------------------------------------
      if (path === "/" || path === "") {
        if (request.method === "GET" || request.method === "HEAD") {
          const base = baseUrl(request, env);
          const accept = (request.headers.get("Accept") || "").toLowerCase();
          const headers = { Link: mcpLinkHeader(base) };
          if (accept.includes("application/json")) {
            return json(serverDiscoveryCard(base), 200, { ...headers, "Cache-Control": "public, max-age=60" });
          }
          if (accept.includes("text/markdown")) {
            return markdownResp(llmsTxt(base), 200, { ...headers, "Cache-Control": "public, max-age=60" });
          }
          if (accept.includes("text/html") || accept === "*/*" || accept === "") {
            return html(homePage(base), 200, headers);
          }
          return text(
            `${SERVER_NAME} v${SERVER_VERSION} — MCP: ${base}/mcp | docs: ${base}/llms.txt\n`,
            200,
            headers,
          );
        }
        if (request.method === "POST" || request.method === "PUT") {
          if (!rateLimit(`create:${clientIp(request)}`, 60, 60_000)) {
            return text("Too Many Requests\n", 429, { "Retry-After": "60" });
          }
          return await handleCreate(request, env);
        }
        return text("Method Not Allowed\n", 405, { Allow: "GET, HEAD, POST, PUT, OPTIONS" });
      }

      // --- web form --------------------------------------------------
      if (path === "/web" || path === "/web/") return await handleWeb(request, env);

      // --- raw alias -------------------------------------------------
      if (path.startsWith("/raw/")) {
        const id = normalizeId(path.slice(5).replace(/\/$/, ""));
        if (!id) return text("Not Found\n", 404);
        if (request.method === "DELETE") {
          if (!rateLimit(`delete:${clientIp(request)}`, 120, 60_000)) {
            return text("Too Many Requests\n", 429, { "Retry-After": "60" });
          }
          return await handleDelete(request, env, id);
        }
        if (request.method === "GET" || request.method === "HEAD") {
          return await handleGetPaste(request, env, id, "raw");
        }
        return text("Method Not Allowed\n", 405, { Allow: "GET, HEAD, DELETE, OPTIONS" });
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
      return text("Method Not Allowed\n", 405, { Allow: "GET, HEAD, DELETE, OPTIONS" });
    } catch (err) {
      const status = err?.status || 500;
      if (status === 413) return text(err.message + "\n", 413);
      if (status === 400) return text(err.message + "\n", 400);
      if (status === 503) return text(err.message + "\n", 503);
      return text(`Internal Server Error: ${err?.message || err}\n`, 500);
    }
  },
};
