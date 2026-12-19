/**
 * cf-pastebin — an MCP-first, paste.rs-compatible pastebin on Cloudflare Workers.
 *
 *   POST   /                       create paste (raw body) -> 201 + raw & .md URLs
 *                                  ?ext=md  ?ttl=3600  ?burn=1
 *   GET    /                       content-negotiated docs (HTML / Markdown / JSON)
 *   GET    /llms.txt               compact LLM-readable reference
 *   GET    /.well-known/mcp.json   MCP server discovery card
 *   GET    /health                 liveness probe
 *   GET    /stats                  KV storage & compression stats
 *   GET    /<id>[?rev=N|?versions=1] raw paste -> text/plain (with ETag, unless burned)
 *   GET    /<id>.diff[?rev=N]      unified diff of revision history (or stored .diff)
 *   GET    /<id>.<ext>[?rev=N]     md -> rendered HTML, code -> highlighted HTML,
 *                                  format -> raw w/ content-type, else plain text
 *   GET    /raw/<id>[?rev=N]       alias for raw
 *   DELETE /<id>                   delete paste (rate limited, token verified)
 *   GET/POST /web                  paste.rs-style web form (POST -> 303)
 *   POST   /mcp                    MCP (Streamable HTTP, JSON-RPC 2.0)
 */

import { marked } from "marked";

const MAX_BYTES = 393216; // 384 KiB, same as paste.rs web form
const MAX_MCP_BYTES = 1048576; // 1 MiB max JSON-RPC payload
const GZIP_MIN_BYTES = 512; // compress KV payloads >= 512 bytes when smaller
const MAX_HISTORY_REVS = 10;
const MAX_HISTORY_BYTES = 131072; // 128 KiB total raw reverse-patch budget
const DEFAULT_BURN_TTL_SECONDS = 86400; // 24h auto-expiry for unread burn-after-read pastes
const MAX_PRUNE_PER_CALL = 50;
const DEFAULT_KV_QUOTA_BYTES = 1_000_000_000; // 1 GB Cloudflare KV free-tier quota
const DEFAULT_HIGH_WATERMARK_PCT = 75;
const DEFAULT_TARGET_PCT = 65;
const DEFAULT_MAINT_MAX_DELETES = 200;
const MAINT_MAX_PAGES = 10; // up to 10,000 keys per maintenance scan
const MAINT_STATE_KEY = "m:last_run";
const ID_LEN = 5;
const ID_MAX_LEN = 8;
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const ID_MAX_UNBIASED = Math.floor(256 / ID_CHARS.length) * ID_CHARS.length; // 252
const KV_PREFIX = "p:";
const KV_LIST_SCAN_LIMIT = 1000;
const SERVER_NAME = "cf-pastebin";
const SERVER_VERSION = "1.3.0";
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
const textDecoder = new TextDecoder();

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, X-Delete-Token, X-Filename, MCP-Protocol-Version, Mcp-Session-Id, Authorization, If-None-Match",
  "Access-Control-Expose-Headers":
    "X-Paste-Id, X-Paste-Size, X-Paste-Raw-Url, X-Paste-Md-Url, X-Paste-View-Url, X-Paste-Rev, X-Paste-Burned, Location, ETag, Link, MCP-Protocol-Version",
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

function prettyJson(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS,
      ...headers,
    },
  });
}

function wantsHtml(request, url) {
  const fmt = (url.searchParams.get("format") || "").toLowerCase();
  if (fmt === "html") return true;
  if (fmt === "json") return false;
  return (request.headers.get("Accept") || "").toLowerCase().includes("text/html");
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KiB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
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

function parseBoolParam(val) {
  if (val === true || val === 1) return true;
  if (!val) return false;
  const s = String(val).trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

function baseUrl(request, env) {
  const override = env?.PUBLIC_BASE_URL || env?.BASE_URL;
  if (override) return String(override).trim().replace(/\/+$/, "");
  const u = new URL(request.url);
  return `${u.protocol}//${u.host}`;
}

function defaultEnvTtl(env) {
  const raw = env?.DEFAULT_TTL_SECONDS;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 60 ? Math.floor(n) : null;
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
    diff_url: rec.history?.length ? `${base}/${rec.id}.diff` : null,
    resource_uri: `paste://${rec.id}`,
    ext: rec.ext,
    size: rec.size,
    created: rec.created,
    updated: rec.updated || null,
    rev: rec.rev || 1,
    history_count: rec.history ? rec.history.length : 0,
    filename: rec.filename || null,
    has_delete_token: Boolean(rec.deleteTokenHash || rec.deleteToken),
    burn_after_read: Boolean(rec.burn),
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
/* compression (gzip for KV storage hygiene)                           */
/* ------------------------------------------------------------------ */

async function streamToBytes(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function gzipBytes(bytes) {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return streamToBytes(cs.readable);
}

async function gunzipBytes(bytes) {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return streamToBytes(ds.readable);
}

async function encodeRecord(rec) {
  const jsonStr = JSON.stringify(rec);
  const rawBytes = textEncoder.encode(jsonStr);
  if (rawBytes.byteLength >= GZIP_MIN_BYTES && typeof CompressionStream === "function") {
    const gz = await gzipBytes(rawBytes);
    if (gz.byteLength < rawBytes.byteLength) {
      return { value: gz, gz: 1, kvSize: gz.byteLength, rawSize: rawBytes.byteLength };
    }
  }
  return { value: jsonStr, gz: 0, kvSize: rawBytes.byteLength, rawSize: rawBytes.byteLength };
}

async function decodeRecord(raw) {
  if (!raw) return null;
  let jsonStr;
  if (typeof raw === "string") {
    jsonStr = raw;
  } else {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.byteLength === 0) return null;
    if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream === "function") {
      jsonStr = textDecoder.decode(await gunzipBytes(bytes));
    } else {
      jsonStr = textDecoder.decode(bytes);
    }
  }
  return JSON.parse(jsonStr);
}

/* ------------------------------------------------------------------ */
/* reverse-patch history & unified diff                                */
/* ------------------------------------------------------------------ */

function makeReversePatch(oldStr, newStr, meta) {
  const oldLen = oldStr.length;
  const newLen = newStr.length;
  const minLen = Math.min(oldLen, newLen);
  let p = 0;
  while (p < minLen && oldStr.charCodeAt(p) === newStr.charCodeAt(p)) p++;
  let s = 0;
  const maxS = minLen - p;
  while (s < maxS && oldStr.charCodeAt(oldLen - 1 - s) === newStr.charCodeAt(newLen - 1 - s)) s++;
  return {
    rev: meta.rev,
    at: meta.at,
    ext: meta.ext,
    size: meta.size,
    p,
    s,
    o: oldStr.slice(p, oldLen - s),
  };
}

function applyReversePatch(newStr, patch) {
  const suffixStart = patch.s > 0 ? newStr.length - patch.s : newStr.length;
  return newStr.slice(0, patch.p) + patch.o + newStr.slice(suffixStart);
}

function pruneHistory(history) {
  const h = Array.isArray(history) ? history.slice(-MAX_HISTORY_REVS) : [];
  let totalBytes = 0;
  for (const e of h) totalBytes += textEncoder.encode(e.o || "").byteLength;
  while (h.length > 0 && totalBytes > MAX_HISTORY_BYTES) {
    const dropped = h.shift();
    totalBytes -= textEncoder.encode(dropped.o || "").byteLength;
  }
  return h;
}

function listRevisions(rec) {
  const revs = [];
  if (Array.isArray(rec.history)) {
    for (const h of rec.history) {
      revs.push({ rev: h.rev, at: h.at, ext: h.ext, size: h.size, current: false });
    }
  }
  revs.push({
    rev: rec.rev || 1,
    at: rec.updated || rec.created,
    ext: rec.ext,
    size: rec.size,
    current: true,
  });
  return revs;
}

function reconstructRevision(rec, targetRev) {
  const currentRev = rec.rev || 1;
  if (targetRev === currentRev) {
    return {
      rev: currentRev,
      at: rec.updated || rec.created,
      ext: rec.ext,
      size: rec.size,
      content: rec.content,
    };
  }
  const history = Array.isArray(rec.history) ? rec.history : [];
  let textNow = rec.content;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    textNow = applyReversePatch(textNow, entry);
    if (entry.rev === targetRev) {
      return {
        rev: entry.rev,
        at: entry.at,
        ext: entry.ext,
        size: entry.size,
        content: textNow,
      };
    }
  }
  throw Object.assign(new Error(`revision ${targetRev} not found for paste ${rec.id}`), { status: 404 });
}

function unifiedDiff(oldText, newText, labelOld, labelNew, context = 3) {
  if (oldText === newText) {
    return `--- ${labelOld}\n+++ ${labelNew}\n`;
  }
  const oldLines = oldText.length ? oldText.split("\n") : [];
  const newLines = newText.length ? newText.split("\n") : [];

  let pre = 0;
  const minLines = Math.min(oldLines.length, newLines.length);
  while (pre < minLines && oldLines[pre] === newLines[pre]) pre++;
  let suf = 0;
  while (
    suf < minLines - pre &&
    oldLines[oldLines.length - 1 - suf] === newLines[newLines.length - 1 - suf]
  ) {
    suf++;
  }

  const oldMid = oldLines.slice(pre, oldLines.length - suf);
  const newMid = newLines.slice(pre, newLines.length - suf);

  const ops = [];
  if (oldMid.length * newMid.length <= 40000) {
    // Standard LCS DP for clean line-level hunks on normal edits
    const m = oldMid.length;
    const n = newMid.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = oldMid[i] === newMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        ops.push({ t: " ", l: oldMid[i], oi: pre + i, ni: pre + j });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ t: "-", l: oldMid[i], oi: pre + i, ni: pre + j });
        i++;
      } else {
        ops.push({ t: "+", l: newMid[j], oi: pre + i, ni: pre + j });
        j++;
      }
    }
    while (i < m) {
      ops.push({ t: "-", l: oldMid[i], oi: pre + i, ni: pre + j });
      i++;
    }
    while (j < n) {
      ops.push({ t: "+", l: newMid[j], oi: pre + i, ni: pre + j });
      j++;
    }
  } else {
    // Bounded fallback for very large rewrites
    for (let i = 0; i < oldMid.length; i++) ops.push({ t: "-", l: oldMid[i], oi: pre + i, ni: pre });
    for (let j = 0; j < newMid.length; j++) ops.push({ t: "+", l: newMid[j], oi: pre + oldMid.length, ni: pre + j });
  }

  // Group into context-windowed hunks around changes
  const allOps = [];
  for (let i = 0; i < pre; i++) allOps.push({ t: " ", l: oldLines[i], oi: i, ni: i });
  for (const op of ops) allOps.push(op);
  for (let i = 0; i < suf; i++) {
    allOps.push({ t: " ", l: oldLines[oldLines.length - suf + i], oi: oldLines.length - suf + i, ni: newLines.length - suf + i });
  }

  const out = [`--- ${labelOld}`, `+++ ${labelNew}`];
  let idx = 0;
  while (idx < allOps.length) {
    if (allOps[idx].t === " ") {
      idx++;
      continue;
    }
    const start = Math.max(0, idx - context);
    let end = Math.min(allOps.length, idx + context + 1);
    while (end < allOps.length) {
      let nextChange = -1;
      for (let k = end; k < Math.min(allOps.length, end + context * 2 + 1); k++) {
        if (allOps[k].t !== " ") {
          nextChange = k;
          break;
        }
      }
      if (nextChange === -1) break;
      end = Math.min(allOps.length, nextChange + context + 1);
    }
    const slice = allOps.slice(start, end);
    const oldStart = slice[0].oi + 1;
    const newStart = slice[0].ni + 1;
    const oldCount = slice.filter((x) => x.t !== "+").length;
    const newCount = slice.filter((x) => x.t !== "-").length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const x of slice) out.push(`${x.t}${x.l}`);
    idx = end;
  }
  return out.join("\n") + "\n";
}

function patchLines(content, replacement, startLine, endLine) {
  const lines = content.split("\n");
  const s = Math.max(1, Math.floor(Number(startLine) || 1));
  const e = endLine != null ? Math.max(s, Math.floor(Number(endLine) || s)) : s;
  const repLines = replacement === "" ? [] : String(replacement).split("\n");
  lines.splice(s - 1, Math.max(0, e - s + 1), ...repLines);
  return lines.join("\n");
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
  const store = kv(env);
  let raw;
  try {
    raw = await store.get(KV_PREFIX + id, "arrayBuffer");
  } catch {
    raw = await store.get(KV_PREFIX + id);
  }
  if (!raw) return null;
  try {
    const rec = await decodeRecord(raw);
    if (!rec || typeof rec.content !== "string") return null;
    if (!rec.id) rec.id = id;
    if (!rec.ext) rec.ext = "txt";
    return rec;
  } catch {
    return null;
  }
}

async function savePaste(env, id, rec) {
  const encoded = await encodeRecord(rec);
  const opts = {
    metadata: {
      ext: rec.ext,
      created: rec.created,
      updated: rec.updated || rec.created,
      size: rec.size,
      kvSize: encoded.kvSize,
      gz: encoded.gz,
      rev: rec.rev || 1,
      burn: rec.burn ? 1 : 0,
      protected: rec.deleteTokenHash || rec.deleteToken ? 1 : 0,
      expiresAt: rec.expiresAt || "",
      filename: rec.filename || "",
    },
  };
  if (rec.ttl) opts.expirationTtl = rec.ttl;
  await kv(env).put(KV_PREFIX + id, encoded.value, opts);
  return encoded;
}

async function allocateId(env) {
  const store = kv(env);
  for (let len = ID_LEN; len <= ID_MAX_LEN; len++) {
    const tries = len === ID_LEN ? 3 : 2;
    for (let i = 0; i < tries; i++) {
      const id = randomId(len);
      if (!(await store.get(KV_PREFIX + id))) return id;
    }
  }
  throw Object.assign(new Error("could not allocate unique paste id"), { status: 503 });
}

async function createPaste(env, { content, ext, ttl, deleteToken, filename, burn }) {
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
  const isBurn = Boolean(burn);
  let validTtl = normalizeTtl(ttl);
  if (validTtl == null) {
    if (isBurn) validTtl = DEFAULT_BURN_TTL_SECONDS;
    else validTtl = defaultEnvTtl(env);
  }
  const id = await allocateId(env);
  const nowMs = Date.now();
  const created = new Date(nowMs).toISOString();
  const token = deleteToken ? String(deleteToken).slice(0, 200) : undefined;
  const rec = {
    v: 3,
    id,
    rev: 1,
    content,
    ext: normalizeExt(ext),
    created,
    size,
    filename: filename ? String(filename).slice(0, 120) : undefined,
    deleteTokenHash: token ? await hashDeleteToken(token) : undefined,
    burn: isBurn || undefined,
    ttl: validTtl || undefined,
    expiresAt: validTtl ? new Date(nowMs + validTtl * 1000).toISOString() : undefined,
  };
  await savePaste(env, id, rec);
  return { rec, deleteToken: token };
}

async function updatePaste(
  env,
  id,
  { content, ext, ttl, filename, deleteToken, startLine, endLine, restoreRev, saveHistory = true, burn },
) {
  const existing = await loadPaste(env, id);
  if (!existing) throw Object.assign(new Error(`paste not found: ${id}`), { status: 404 });
  if (!(await verifyDeleteToken(existing, deleteToken))) {
    throw Object.assign(new Error("delete_token required or incorrect"), { status: 403 });
  }

  let nextContent = existing.content;
  let nextExt = ext !== undefined ? normalizeExt(ext) : existing.ext;

  if (restoreRev != null) {
    const target = reconstructRevision(existing, Math.floor(Number(restoreRev)));
    nextContent = target.content;
    if (ext === undefined && target.ext) nextExt = target.ext;
  } else if (startLine !== undefined && content !== undefined) {
    nextContent = patchLines(existing.content, content, startLine, endLine);
  } else if (content !== undefined) {
    nextContent = content;
  }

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

  const nextBurn = burn !== undefined ? Boolean(burn) : Boolean(existing.burn);
  let history = Array.isArray(existing.history) ? existing.history.slice() : [];
  if (saveHistory && !nextBurn && nextContent !== existing.content) {
    history.push(
      makeReversePatch(existing.content, nextContent, {
        rev: existing.rev || 1,
        at: existing.updated || existing.created,
        ext: existing.ext,
        size: existing.size,
      }),
    );
    history = pruneHistory(history);
  }

  const rec = {
    ...existing,
    v: 3,
    id: existing.id,
    rev: (existing.rev || 1) + 1,
    content: nextContent,
    ext: nextExt,
    updated: new Date(nowMs).toISOString(),
    size,
    burn: nextBurn || undefined,
    history: history.length ? history : undefined,
    filename:
      filename !== undefined ? (filename ? String(filename).slice(0, 120) : undefined) : existing.filename,
    ttl: nextTtl || undefined,
    expiresAt: nextExpiresAt,
  };
  await savePaste(env, id, rec);
  return rec;
}

async function appendPaste(env, id, { content, separator = "\n", deleteToken, saveHistory = true }) {
  if (typeof content !== "string" || content.length === 0) {
    throw Object.assign(new Error("empty append content"), { status: 400 });
  }
  const existing = await loadPaste(env, id);
  if (!existing) throw Object.assign(new Error(`paste not found: ${id}`), { status: 404 });
  if (!(await verifyDeleteToken(existing, deleteToken))) {
    throw Object.assign(new Error("delete_token required or incorrect"), { status: 403 });
  }
  const sep = separator == null ? "\n" : String(separator);
  const nextContent = existing.content + sep + content;
  return updatePaste(env, id, { content: nextContent, deleteToken, saveHistory });
}

function mapKeyMeta(k) {
  const id = k.name.slice(KV_PREFIX.length);
  const meta = k.metadata || {};
  return {
    id,
    ext: meta.ext || "txt",
    size: meta.size ?? null,
    kv_size: meta.kvSize ?? meta.size ?? null,
    gz: Boolean(meta.gz),
    rev: meta.rev ?? 1,
    burn_after_read: Boolean(meta.burn),
    has_delete_token: Boolean(meta.protected),
    created: meta.created || null,
    updated: meta.updated || null,
    expires_at: meta.expiresAt || null,
    filename: meta.filename || null,
  };
}

function computeStorageStats(items, listComplete) {
  let rawBytes = 0;
  let kvBytes = 0;
  let compressedCount = 0;
  let burnCount = 0;
  let permanentCount = 0;
  let expiringCount = 0;
  for (const p of items) {
    rawBytes += p.size || 0;
    kvBytes += p.kv_size ?? p.size ?? 0;
    if (p.gz) compressedCount++;
    if (p.burn_after_read) burnCount++;
    if (p.expires_at) expiringCount++;
    else permanentCount++;
  }
  const largest = [...items]
    .sort((a, b) => (b.kv_size || b.size || 0) - (a.kv_size || a.size || 0))
    .slice(0, 5)
    .map((p) => ({ id: p.id, ext: p.ext, size: p.size, kv_size: p.kv_size, filename: p.filename }));
  const oldestPermanent = items
    .filter((p) => !p.expires_at)
    .sort((a, b) => String(a.created || "").localeCompare(String(b.created || "")))
    .slice(0, 5)
    .map((p) => ({ id: p.id, ext: p.ext, created: p.created, size: p.size, kv_size: p.kv_size }));

  return {
    paste_count: items.length,
    list_complete: listComplete,
    logical_bytes: rawBytes,
    stored_kv_bytes: kvBytes,
    compression_ratio: rawBytes > 0 ? Number((kvBytes / rawBytes).toFixed(3)) : 1,
    compressed_count: compressedCount,
    burn_after_read_count: burnCount,
    permanent_count: permanentCount,
    expiring_count: expiringCount,
    largest,
    oldest_permanent: oldestPermanent,
  };
}

function quotaConfig(env) {
  const num = (v, fallback, min, max) => {
    if (v == null || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(n, min), max);
  };
  const limitBytes = Math.floor(num(env?.KV_QUOTA_BYTES, DEFAULT_KV_QUOTA_BYTES, 1024, 100_000_000_000));
  const highWatermarkPct = num(env?.KV_HIGH_WATERMARK_PCT, DEFAULT_HIGH_WATERMARK_PCT, 1, 99);
  const targetPct = Math.min(num(env?.KV_TARGET_PCT, DEFAULT_TARGET_PCT, 0, highWatermarkPct), highWatermarkPct);
  const maxDeletes = Math.floor(num(env?.MAINT_MAX_DELETES, DEFAULT_MAINT_MAX_DELETES, 1, 900));
  const evictProtected = parseBoolParam(env?.MAINT_EVICT_PROTECTED);
  return {
    limitBytes,
    highWatermarkPct,
    highWatermarkBytes: Math.floor((limitBytes * highWatermarkPct) / 100),
    targetPct,
    targetBytes: Math.floor((limitBytes * targetPct) / 100),
    maxDeletes,
    evictProtected,
  };
}

async function scanAllPastes(env, maxPages = MAINT_MAX_PAGES) {
  const store = kv(env);
  const items = [];
  let cursor;
  let listComplete = true;
  for (let page = 0; page < maxPages; page++) {
    const res = await store.list({ prefix: KV_PREFIX, limit: KV_LIST_SCAN_LIMIT, cursor });
    for (const k of res.keys) items.push(mapKeyMeta(k));
    if (res.list_complete || !res.cursor) {
      listComplete = true;
      break;
    }
    listComplete = false;
    cursor = res.cursor;
  }
  return { items, listComplete };
}

async function loadLastMaintenance(env) {
  try {
    const raw = await kv(env).get(MAINT_STATE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function runMaintenance(env, { dryRun = false, persist = false } = {}) {
  const cfg = quotaConfig(env);
  const { items, listComplete } = await scanAllPastes(env);
  let storedBytes = 0;
  for (const p of items) storedBytes += p.kv_size ?? p.size ?? 0;

  const usagePct = cfg.limitBytes > 0 ? Number(((storedBytes / cfg.limitBytes) * 100).toFixed(4)) : 0;
  const overThreshold = storedBytes > cfg.highWatermarkBytes;
  const toEvict = [];
  let skippedProtected = 0;
  let projectedBytes = storedBytes;

  if (overThreshold) {
    const oldestFirst = [...items].sort((a, b) => {
      const ta = String(a.updated || a.created || "");
      const tb = String(b.updated || b.created || "");
      return ta !== tb ? ta.localeCompare(tb) : a.id.localeCompare(b.id);
    });
    for (const p of oldestFirst) {
      if (projectedBytes <= cfg.targetBytes || toEvict.length >= cfg.maxDeletes) break;
      if (p.has_delete_token && !cfg.evictProtected) {
        skippedProtected++;
        continue;
      }
      toEvict.push(p);
      projectedBytes -= p.kv_size ?? p.size ?? 0;
    }
  }

  let freedRaw = 0;
  let freedKv = 0;
  for (const p of toEvict) {
    freedRaw += p.size || 0;
    freedKv += p.kv_size ?? p.size ?? 0;
  }

  if (!dryRun && toEvict.length > 0) {
    const store = kv(env);
    for (const p of toEvict) {
      await store.delete(KV_PREFIX + p.id);
    }
  }

  const report = {
    ran_at: new Date().toISOString(),
    dry_run: Boolean(dryRun),
    status: !overThreshold ? "ok" : toEvict.length > 0 ? (dryRun ? "would_evict" : "evicted") : "over_quota_no_candidates",
    list_complete: listComplete,
    quota_bytes: cfg.limitBytes,
    high_watermark_pct: cfg.highWatermarkPct,
    high_watermark_bytes: cfg.highWatermarkBytes,
    target_pct: cfg.targetPct,
    target_bytes: cfg.targetBytes,
    usage_pct: usagePct,
    stored_kv_bytes: storedBytes,
    projected_kv_bytes: dryRun ? storedBytes : Math.max(0, projectedBytes),
    matched_count: toEvict.length,
    deleted_count: dryRun ? 0 : toEvict.length,
    freed_raw_bytes: freedRaw,
    freed_kv_bytes: freedKv,
    skipped_protected: skippedProtected,
    candidates: toEvict.slice(0, 50).map((p) => ({
      id: p.id,
      ext: p.ext,
      size: p.size,
      kv_size: p.kv_size,
      created: p.created,
      updated: p.updated,
      filename: p.filename,
    })),
  };

  if (persist && !dryRun) {
    const summary = { ...report };
    delete summary.candidates;
    await kv(env).put(MAINT_STATE_KEY, JSON.stringify(summary));
  }
  return report;
}

async function listPastesSorted(env, { limit = 20, cursor, ext, query, includeStats = false } = {}) {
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

  const res = await kv(env).list({
    prefix: KV_PREFIX,
    limit: KV_LIST_SCAN_LIMIT,
    cursor: kvCursor || undefined,
  });

  const allItems = res.keys.map(mapKeyMeta);
  const extFilter = ext ? normalizeExt(ext) : null;
  const q = query ? String(query).trim().toLowerCase() : "";

  let items = allItems;
  if (extFilter) items = items.filter((p) => p.ext === extFilter);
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

  let stats;
  if (includeStats) {
    stats = computeStorageStats(allItems, res.list_complete);
    const cfg = quotaConfig(env);
    const usagePct = cfg.limitBytes > 0 ? Number(((stats.stored_kv_bytes / cfg.limitBytes) * 100).toFixed(4)) : 0;
    stats.quota = {
      limit_bytes: cfg.limitBytes,
      high_watermark_pct: cfg.highWatermarkPct,
      high_watermark_bytes: cfg.highWatermarkBytes,
      target_pct: cfg.targetPct,
      target_bytes: cfg.targetBytes,
      usage_pct: usagePct,
      over_threshold: stats.stored_kv_bytes > cfg.highWatermarkBytes,
      cron: "0 3 * * *",
      last_run: await loadLastMaintenance(env),
    };
  }

  return {
    items: page,
    cursor: nextCursor,
    listComplete,
    scanned: res.keys.length,
    ...(stats ? { stats } : {}),
  };
}

async function prunePastes(env, { dryRun = true, olderThanDays, largerThanBytes, ext } = {}) {
  const hasAge = olderThanDays != null && Number(olderThanDays) > 0;
  const hasSize = largerThanBytes != null && Number(largerThanBytes) > 0;
  const hasExt = ext != null && String(ext).trim() !== "";
  if (!hasAge && !hasSize && !hasExt) {
    throw Object.assign(
      new Error("prune_pastes requires at least one filter: older_than_days, larger_than_bytes, or ext"),
      { status: 400 },
    );
  }
  const res = await kv(env).list({ prefix: KV_PREFIX, limit: KV_LIST_SCAN_LIMIT });
  const cutoffMs = hasAge ? Date.now() - Number(olderThanDays) * 86400_000 : null;
  const minBytes = hasSize ? Number(largerThanBytes) : null;
  const extFilter = hasExt ? normalizeExt(ext) : null;

  const matched = [];
  let skippedProtected = 0;
  for (const k of res.keys) {
    const p = mapKeyMeta(k);
    if (extFilter && p.ext !== extFilter) continue;
    if (minBytes != null && (p.size || 0) < minBytes) continue;
    if (cutoffMs != null) {
      const ts = Date.parse(p.updated || p.created || "");
      if (!Number.isFinite(ts) || ts >= cutoffMs) continue;
    }
    if (p.has_delete_token) {
      skippedProtected++;
      continue;
    }
    matched.push(p);
  }

  matched.sort((a, b) => String(a.created || "").localeCompare(String(b.created || "")));
  const batch = matched.slice(0, MAX_PRUNE_PER_CALL);

  let freedRaw = 0;
  let freedKv = 0;
  for (const p of batch) {
    freedRaw += p.size || 0;
    freedKv += p.kv_size ?? p.size ?? 0;
  }

  if (!dryRun) {
    const store = kv(env);
    for (const p of batch) {
      await store.delete(KV_PREFIX + p.id);
    }
  }

  return {
    dry_run: Boolean(dryRun),
    matched_count: matched.length,
    deleted_count: dryRun ? 0 : batch.length,
    freed_raw_bytes: freedRaw,
    freed_kv_bytes: freedKv,
    skipped_protected: skippedProtected,
    truncated: matched.length > batch.length,
    candidates: batch.map((p) => ({
      id: p.id,
      ext: p.ext,
      size: p.size,
      kv_size: p.kv_size,
      created: p.created,
      filename: p.filename,
    })),
  };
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

const SHARED_CSS = `:root{color-scheme:light dark;--bg:#fafafa;--surface:#fff;--fg:#111827;--muted:#6b7280;--line:#e5e7eb;--soft:#f3f4f6;--accent:#2563eb;--accent-fg:#fff;--ok:#15803d;--ok-bg:#dcfce7;--warn-bg:#fef9c3;--warn-line:#eab308;--warn-fg:#713f12;--danger:#b91c1c;--danger-bg:#fee2e2;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
@media(prefers-color-scheme:dark){:root{--bg:#0b0e14;--surface:#121721;--fg:#e5e7eb;--muted:#94a3b8;--line:#232b3b;--soft:#1a2232;--accent:#3b82f6;--ok:#4ade80;--ok-bg:#0f2e1c;--warn-bg:#2e2508;--warn-line:#a16207;--warn-fg:#fde68a;--danger:#f87171;--danger-bg:#321417}}
*{box-sizing:border-box}html,body{margin:0;padding:0;background:var(--bg);color:var(--fg);font:14px/1.55 var(--sans);-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
code,pre{font-family:var(--mono)}
.nav{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 16px;background:color-mix(in srgb,var(--surface) 88%,transparent);backdrop-filter:blur(8px);border-bottom:1px solid var(--line);font-size:12px}
.brand{display:inline-flex;align-items:center;gap:6px;font:600 13px/1 var(--mono);color:var(--fg);text-decoration:none}.brand:hover{text-decoration:none;opacity:.85}
.dot{width:8px;height:8px;border-radius:99px;background:var(--accent);display:inline-block}
.pill{display:inline-flex;align-items:center;padding:2px 7px;border-radius:99px;background:var(--soft);color:var(--muted);font:500 11px/1.4 var(--mono);border:1px solid var(--line)}
.pill.ok{background:var(--ok-bg);color:var(--ok);border-color:transparent}.pill.warn{background:var(--warn-bg);color:var(--warn-fg);border-color:transparent}.pill.del{background:var(--danger-bg);color:var(--danger);border-color:transparent}
.sp{flex:1}
.btn{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:7px;border:1px solid var(--line);background:var(--surface);color:var(--fg);font:500 12px/1.4 var(--sans);cursor:pointer;text-decoration:none}.btn:hover{background:var(--soft);text-decoration:none}
.btn.pri{background:var(--accent);color:var(--accent-fg);border-color:var(--accent)}.btn.pri:hover{filter:brightness(1.06);background:var(--accent)}
.btn:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.banner{padding:9px 16px;font:12px/1.4 var(--mono);background:var(--warn-bg);color:var(--warn-fg);border-bottom:1px solid var(--warn-line)}
.wrap{max-width:960px;margin:0 auto;padding:20px 16px 40px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:14px}
.codebox{position:relative;background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:11px 13px;overflow:auto;font:12.5px/1.5 var(--mono);margin:8px 0 0;white-space:pre-wrap;word-break:break-word}
.codebox .cp{position:absolute;top:6px;right:6px;padding:2px 7px;font-size:11px}
.muted{color:var(--muted)}`;

const PAGE_CSS = `${SHARED_CSS}
.doc-shell{max-width:960px;margin:16px auto;padding:0 16px 32px}
.doc-card{background:var(--surface);border:1px solid var(--line);border-radius:10px;overflow:hidden}
pre.code{margin:0;padding:16px;overflow:auto;font:13px/1.55 var(--mono);tab-size:4;background:var(--surface)}
pre.code.wrapped{white-space:pre-wrap;word-break:break-word}
pre.code code{font-family:inherit;background:transparent;padding:0}
.markdown-body{box-sizing:border-box;max-width:860px;margin:0 auto;padding:28px 24px;background:var(--surface)!important;color:var(--fg)!important;font-family:var(--sans)!important}
.markdown-body pre{background:var(--soft)!important;border:1px solid var(--line);padding:12px;overflow:auto;border-radius:8px}
.markdown-body code{background:var(--soft)!important;padding:.15em .35em;border-radius:4px;font-size:90%}
.markdown-body pre code{background:transparent!important;padding:0}
.markdown-body table{border-collapse:collapse}
.markdown-body th,.markdown-body td{border:1px solid var(--line)!important;padding:6px 10px}
.markdown-body blockquote{margin:0;padding:0 1em;color:var(--muted)!important;border-left:3px solid var(--line)!important}
.markdown-body img{max-width:100%;border-radius:6px}`;

const COPY_SCRIPT = `<script>document.addEventListener("click",async function(e){var b=e.target.closest("button[data-copy]");if(!b)return;var o=b.textContent;try{await navigator.clipboard.writeText(b.dataset.copy);b.textContent="Copied"}catch(_){b.textContent="Failed"}setTimeout(function(){b.textContent=o},1200)});document.addEventListener("click",function(e){var w=e.target.closest("button[data-wrap]");if(!w)return;var p=document.querySelector("pre.code");if(!p)return;var on=p.classList.toggle("wrapped");w.textContent=on?"No wrap":"Wrap"});</script>`;

function pastePage({ title, bar, banner = "", bodyHtml, extraHead = "", extraScript = "" }) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><meta name="robots" content="noindex,nofollow">
<style>${PAGE_CSS}</style>${extraHead}</head>
<body><header class="nav">${bar}</header>${banner ? `<div class="banner">${escapeHtml(banner)}</div>` : ""}<main class="doc-shell"><div class="doc-card">${bodyHtml}</div></main>${COPY_SCRIPT}${extraScript}</body></html>`;
}

function pasteBar(base, rec, { revLabel, isCode = false } = {}) {
  const safeBase = escapeHtml(base);
  const safeId = escapeHtml(rec.id);
  const rawLink = `${safeBase}/${safeId}`;
  const mcpUri = `paste://${safeId}`;
  const hasHist = Array.isArray(rec.history) && rec.history.length > 0;
  return `<a class="brand" href="/"><span class="dot"></span>${SERVER_NAME}</a>
<span class="pill">${safeId}</span>${rec.filename ? `<span class="pill">${escapeHtml(rec.filename)}</span>` : ""}
<span class="pill">${escapeHtml(rec.ext)}</span><span class="pill">${rec.size} B</span><span class="pill">${escapeHtml(revLabel || `r${rec.rev || 1}`)}</span>
<span class="muted" style="font-family:var(--mono);font-size:11px">${escapeHtml(rec.updated || rec.created)}${rec.updated ? " (edited)" : ""}</span>
<span class="sp"></span>
${isCode ? `<button type="button" class="btn" data-wrap>Wrap</button>` : ""}
${hasHist ? `<a class="btn" href="${safeBase}/${safeId}.diff">Diff</a>` : ""}
<a class="btn" href="${rawLink}">Raw</a>
${MD_EXTS.has(rec.ext) ? `<a class="btn" href="${safeBase}/${safeId}.md">Rendered</a>` : ""}
<button type="button" class="btn" data-copy="${rawLink}">Copy URL</button>
<button type="button" class="btn" data-copy="${mcpUri}" title="MCP resource URI">Copy URI</button>`;
}

const HLJS_LANG = {
  js: "javascript", ts: "typescript", tsx: "typescript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", rb: "ruby", rs: "rust", kt: "kotlin", kts: "kotlin", cs: "csharp",
  sh: "bash", zsh: "bash", bash: "bash", ps1: "powershell", bat: "dos", cmd: "dos",
  yml: "yaml", htm: "xml", html: "xml", xhtml: "xml", svg: "xml", xml: "xml",
  toml: "ini", cfg: "ini", conf: "ini", dockerfile: "dockerfile", makefile: "makefile",
  tex: "latex", latex: "latex", bib: "latex", jsonc: "json", json5: "json",
  vue: "xml", svelte: "xml", graphql: "graphql", gql: "graphql", proto: "protobuf",
  txt: "plaintext", text: "plaintext", log: "plaintext", csv: "plaintext", diff: "diff", patch: "diff",
};

function renderCodePage(base, rec, { langOverride, contentOverride, titleOverride, burned = false, revLabel } = {}) {
  const lang = langOverride || HLJS_LANG[rec.ext] || rec.ext;
  const title = titleOverride || (rec.filename ? `${rec.filename} (${rec.id}.${rec.ext})` : `${rec.id}.${rec.ext}`);
  const bodyContent = contentOverride !== undefined ? contentOverride : rec.content;
  return pastePage({
    title,
    bar: pasteBar(base, rec, { revLabel, isCode: true }),
    banner: burned ? "Burn after reading: this paste has been deleted from storage." : "",
    extraHead: `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11/styles/github.min.css" media="(prefers-color-scheme: light)"><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11/styles/github-dark.min.css" media="(prefers-color-scheme: dark)">`,
    bodyHtml: `<pre class="code"><code class="language-${escapeHtml(lang)}">${escapeHtml(bodyContent)}</code></pre>`,
    extraScript: `<script src="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11/highlight.min.js"></script><script>try{hljs.highlightAll()}catch(e){}</script>`,
  });
}

function renderMarkdownPage(base, rec, { contentOverride, burned = false, revLabel } = {}) {
  const title = rec.filename ? `${rec.filename} (${rec.id}.md)` : `${rec.id}.md`;
  const bodyContent = contentOverride !== undefined ? contentOverride : rec.content;
  return pastePage({
    title,
    bar: pasteBar(base, rec, { revLabel }),
    banner: burned ? "Burn after reading: this paste has been deleted from storage." : "",
    extraHead: `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/github-markdown-css@5/github-markdown.min.css">`,
    bodyHtml: `<article class="markdown-body">${renderMarkdown(bodyContent)}</article>`,
  });
}

function serverDiscoveryCard(base) {
  return {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    description:
      "MCP-first, paste.rs-compatible pastebin on Cloudflare Workers with gzip KV storage, burn-after-reading, revision history/diffs, append/patch edits, Markdown rendering, and syntax highlighting.",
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
      stats: `${base}/stats`,
      create: `POST ${base}/[?ext=md][&ttl=3600][&burn=1]`,
      raw: `GET ${base}/<id>[?rev=N|?versions=1]`,
      diff: `GET ${base}/<id>.diff[?rev=N]`,
      rendered: `GET ${base}/<id>.<ext>[?rev=N]`,
      delete: `DELETE ${base}/<id>[?token=...]`,
    },
    limits: {
      maxBytes: MAX_BYTES,
      minTtlSeconds: 60,
      maxHistoryRevs: MAX_HISTORY_REVS,
      maxHistoryBytes: MAX_HISTORY_BYTES,
      burnDefaultTtlSeconds: DEFAULT_BURN_TTL_SECONDS,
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

> MCP-first, paste.rs-compatible pastebin on Cloudflare Workers with gzip KV storage, burn-after-reading, append/patch updates, and inline revision history.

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
- \`create_paste\` — store text (content, ext?, ttl_seconds?, burn_after_read?, delete_token?, filename?) -> id, url, raw_url, markdown_url, view_url, resource_uri
- \`read_paste\` — read paste by id (format: raw | markdown | info | diff | history, optional rev, start_line, end_line)
- \`update_paste\` — replace content, line-range patch (start_line/end_line), restore_rev, or update metadata in place (records reverse-patch history)
- \`append_paste\` — append text (with optional separator) to an existing paste while recording compact history
- \`delete_paste\` — delete paste by id (requires delete_token if protected)
- \`list_pastes\` — list newest-first with ext/query filters, cursor pagination, and optional include_stats
- \`prune_pastes\` — reclaim KV space (dry_run=true by default; filters: older_than_days, larger_than_bytes, ext; skips token-protected pastes)

### Resources & Prompts
- Resources: \`paste://{id}\` (raw text), \`paste://{id}.md\` (rendered HTML)
- Prompts: \`share_markdown\`, \`inspect_paste\`

## HTTP API (paste.rs compatible)
- \`POST ${base}/[?ext=md][&ttl=3600][&burn=1]\` — body = raw text -> 201 with raw URL then .md URL
  - Headers: \`X-Delete-Token\`, \`X-Filename\` (auto-infers ext if \`?ext=\` omitted)
  - Burn pastes auto-delete on first non-HEAD read and default to a 24h TTL if omitted
  - Limits: empty -> 400 | > ${MAX_BYTES} bytes (384 KiB) -> 413 | rate limit -> 429
- \`GET ${base}/<id>[?rev=N|?versions=1]\` — raw text/plain (ETag / 304; no-store if burn)
- \`GET ${base}/<id>.diff[?rev=N]\` — unified diff (or stored .diff paste when no history/rev)
- \`GET ${base}/<id>.<ext>[?rev=N]\` — md -> rendered HTML, code -> highlighted HTML, csv/tsv/txt/... -> matching Content-Type
- \`GET ${base}/raw/<id>\` — alias for raw (supports GET, HEAD, DELETE)
- \`DELETE ${base}/<id>[?token=...]\` — delete (403 if token missing/wrong)
- \`GET ${base}/stats\` — KV storage & gzip compression breakdown
- \`GET/POST ${base}/web\` — web form (POST -> 303 to paste)
- \`GET ${base}/health\` — JSON health check
`;
}

function homePage(base) {
  const sb = escapeHtml(base);
  const cfg = JSON.stringify({ mcpServers: { pastebin: { type: "http", url: `${base}/mcp` } } });
  const tools = [
    ["create_paste", "Store text (ext, ttl, burn_after_read)", ""],
    ["read_paste", "Read raw, HTML, info, history, diff", "ok"],
    ["update_paste", "Replace, line patch, or restore rev", ""],
    ["append_paste", "Append logs or notes in place", ""],
    ["delete_paste", "Delete by id (token verified)", "del"],
    ["list_pastes", "Newest-first search + KV stats", "ok"],
    ["prune_pastes", "Dry-run filter / 75% quota cleanup", "warn"],
  ].map(([n, d, c]) => `<div class="ti"><span class="pill ${c}">${n}</span><span class="muted">${d}</span></div>`).join("");
  const apiText = `POST ${base}/[?ext=md][&ttl=3600][&burn=1]  create -> 201 + raw & .md URLs
GET  ${base}/<id>[?rev=N|?versions=1]         raw text/plain (ETag / 304)
GET  ${base}/<id>.diff[?rev=N]                unified revision diff
GET  ${base}/<id>.<ext>[?rev=N]               .md HTML | code hljs | csv/txt/...
GET  ${base}/raw/<id>                         raw alias (GET, HEAD, DELETE)
DELETE ${base}/<id>[?token=...]               delete (403 if wrong token)
GET  ${base}/stats                            KV bytes, gzip ratio & quota`;
  const curlCreate = `curl --data-binary @notes.md "${base}/?ext=md"`;
  const curlBurn = `echo "secret" | curl --data-binary @- "${base}/?burn=1"`;
  const curlDel = `curl -X DELETE ${base}/<id>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${SERVER_NAME}</title><meta name="description" content="MCP-first, paste.rs-compatible pastebin on Cloudflare Workers">
<style>${SHARED_CSS}
.hero{padding:10px 0 18px}.hero h1{margin:0 0 6px;font-size:24px;letter-spacing:-.02em}.hero p{margin:0 0 14px;color:var(--muted);max-width:600px}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}.stats{display:flex;gap:6px;flex-wrap:wrap}
h2{margin:0 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.tgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:8px;margin-top:10px}
.ti{display:flex;align-items:center;gap:8px;padding:7px 9px;border:1px solid var(--line);border-radius:8px;font-size:12px}
.foot{display:flex;gap:12px;flex-wrap:wrap;font:12px var(--mono);color:var(--muted);padding-top:4px}</style></head>
<body>
<header class="nav"><a class="brand" href="/"><span class="dot"></span>${SERVER_NAME}</a><span class="pill">v${SERVER_VERSION}</span><span class="sp"></span>
<a class="btn" href="/stats">Stats</a><a class="btn" href="/llms.txt">llms.txt</a><a class="btn" href="/.well-known/mcp.json">MCP JSON</a><a class="btn pri" href="/web">New Paste</a></header>
<main class="wrap">
<section class="hero"><h1>Minimal, MCP-first pastebin</h1>
<p>Share Markdown, code, and logs via agents or curl. Gzip KV storage, burn-after-reading, inline diffs, and automatic 75% quota maintenance.</p>
<div class="actions"><a class="btn pri" href="${sb}/web">Open Web Composer</a><button type="button" class="btn" data-copy="${escapeHtml(cfg)}">Copy MCP Config</button><a class="btn" href="${sb}/stats">Storage Stats</a></div>
<div class="stats"><span class="pill">384 KiB max</span><span class="pill">gzip KV</span><span class="pill">10-rev diffs</span><span class="pill">burn-after-reading</span><span class="pill">75% auto-prune</span></div></section>
<section class="card"><h2>MCP</h2>
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><code class="pill">POST ${sb}/mcp</code><span class="muted" style="font-size:12px">Streamable HTTP &middot; JSON-RPC 2.0 &middot; stateless &middot; no auth</span></div>
<pre class="codebox">${escapeHtml(JSON.stringify({ mcpServers: { pastebin: { type: "http", url: `${base}/mcp` } } }, null, 2))}<button type="button" class="btn cp" data-copy="${escapeHtml(cfg)}">Copy</button></pre>
<div class="tgrid">${tools}</div>
<p class="muted" style="font-size:12px;margin:10px 0 0">Resources: <code>paste://{id}</code>, <code>paste://{id}.md</code> &middot; Prompts: <code>share_markdown</code>, <code>inspect_paste</code></p></section>
<section class="card"><h2>API USAGE</h2>
<pre class="codebox">${escapeHtml(apiText)}</pre>
<pre class="codebox">${escapeHtml(curlCreate)}<button type="button" class="btn cp" data-copy="${escapeHtml(curlCreate)}">Copy</button></pre>
<pre class="codebox">${escapeHtml(curlBurn)}<button type="button" class="btn cp" data-copy="${escapeHtml(curlBurn)}">Copy</button></pre>
<pre class="codebox">${escapeHtml(curlDel)}<button type="button" class="btn cp" data-copy="${escapeHtml(curlDel)}">Copy</button></pre>
<p class="muted" style="font-size:12px;margin:10px 0 0">Headers: <code>X-Delete-Token</code>, <code>X-Filename</code> (auto-infers ext) &middot; Content negotiation on <code>GET /</code>: <code>Accept: application/json</code> or <code>text/markdown</code></p></section>
<footer class="foot"><a href="/web">${sb}/web</a><a href="/.well-known/mcp.json">${sb}/.well-known/mcp.json</a><a href="/llms.txt">${sb}/llms.txt</a><a href="/stats">${sb}/stats</a><a href="/health">${sb}/health</a></footer>
</main>${COPY_SCRIPT}</body></html>`;
}

const FORM_EXTS = [
  "txt", "md", "markdown", "js", "ts", "jsx", "tsx", "json", "py", "rb", "go", "rs",
  "java", "c", "cpp", "h", "cs", "php", "sh", "bash", "sql", "html", "css", "scss",
  "xml", "yaml", "yml", "toml", "ini", "csv", "tsv", "log", "diff", "patch", "tex",
  "bib", "r", "lua", "perl", "swift", "kt", "dockerfile", "makefile",
];

function webFormPage(base) {
  const options = FORM_EXTS.map(
    (e) => `<option${e === "txt" ? " selected" : ""} value="${e}">${e}</option>`,
  ).join("");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>New Paste | ${SERVER_NAME}</title>
<style>${SHARED_CSS}
.comp{max-width:960px;margin:16px auto;padding:0 16px 28px;display:flex;flex-direction:column;gap:10px}
.ed{background:var(--surface);border:1px solid var(--line);border-radius:10px;overflow:hidden;display:flex;flex-direction:column}
.ed.drag{border-color:var(--accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 25%,transparent)}
textarea{width:100%;min-height:46vh;resize:vertical;padding:14px;border:0;background:transparent;color:var(--fg);font:13px/1.55 var(--mono);outline:0}
.meter{height:3px;background:var(--soft)}.meter>i{display:block;height:100%;width:0;background:var(--accent);transition:width .1s}
.bar2{display:flex;gap:10px;flex-wrap:wrap;align-items:center;padding:10px 12px;border-top:1px solid var(--line);background:var(--soft)}
label.f{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--muted)}
select,input[type=text],input[type=number],input[type=password]{padding:4px 8px;background:var(--surface);color:var(--fg);border:1px solid var(--line);border-radius:7px;font:12px var(--sans)}
.chk{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--fg);cursor:pointer}
.hint{display:flex;gap:10px;flex-wrap:wrap;justify-content:space-between;font:11.5px var(--mono);color:var(--muted)}</style></head>
<body>
<header class="nav"><a class="brand" href="/"><span class="dot"></span>${SERVER_NAME}</a><span class="pill">New paste</span><span class="sp"></span><span id="bc" class="pill">0 / ${MAX_BYTES} B</span><a class="btn" href="/stats">Stats</a></header>
<main class="comp">
<form id="pf" method="post" action="/web">
<div class="ed" id="ed">
<textarea id="ta" name="content" required minlength="1" maxlength="${MAX_BYTES}" placeholder="Paste text, Markdown, or code here — or drop a file..."></textarea>
<div class="meter"><i id="mb"></i></div>
<div class="bar2">
<label class="f" for="ext">Ext <select id="ext" name="ext">${options}</select></label>
<label class="f" for="fn">File <input id="fn" type="text" name="filename" placeholder="notes.md" maxlength="120" style="width:120px"></label>
<label class="f" for="ttl">TTL(s) <input id="ttl" type="number" name="ttl" min="60" placeholder="forever" style="width:82px"></label>
<label class="f" for="tk">Token <input id="tk" type="password" name="delete_token" placeholder="optional" maxlength="200" style="width:96px"></label>
<label class="chk" for="burn"><input id="burn" type="checkbox" name="burn" value="1">Burn after read</label>
<span class="sp"></span>
<button type="submit" class="btn pri">Create Paste</button>
</div></div></form>
<div class="hint"><span>Drop file to load &middot; Tab indents &middot; Ctrl/Cmd+Enter submits</span><span>MCP: <code>${escapeHtml(base)}/mcp</code> &middot; <a href="/llms.txt">llms.txt</a> &middot; <a href="/.well-known/mcp.json">mcp.json</a></span></div>
</main>
<script>(function(){var ta=document.getElementById("ta"),ed=document.getElementById("ed"),fn=document.getElementById("fn"),ex=document.getElementById("ext"),bc=document.getElementById("bc"),mb=document.getElementById("mb"),pf=document.getElementById("pf"),enc=new TextEncoder(),M=${MAX_BYTES};
function up(){var n=enc.encode(ta.value).length,p=Math.min(100,n/M*100);bc.textContent=n+" / "+M+" B";mb.style.width=p+"%";mb.style.background=n>M?"var(--danger)":p>80?"var(--warn-line)":"var(--accent)";}
ta.addEventListener("input",up);
ta.addEventListener("keydown",function(e){if(e.key==="Tab"){e.preventDefault();var s=ta.selectionStart,t=ta.selectionEnd;ta.value=ta.value.slice(0,s)+"  "+ta.value.slice(t);ta.selectionStart=ta.selectionEnd=s+2;up();}else if((e.ctrlKey||e.metaKey)&&e.key==="Enter"){pf.requestSubmit();}});
["dragover","dragenter"].forEach(function(ev){ed.addEventListener(ev,function(e){e.preventDefault();ed.classList.add("drag");});});
["dragleave","drop"].forEach(function(ev){ed.addEventListener(ev,function(e){e.preventDefault();ed.classList.remove("drag");});});
ed.addEventListener("drop",function(e){var f=e.dataTransfer.files[0];if(!f)return;fn.value=f.name;var d=f.name.lastIndexOf(".");if(d>0){var k=f.name.slice(d+1).toLowerCase();for(var i=0;i<ex.options.length;i++)if(ex.options[i].value===k){ex.value=k;break;}}f.text().then(function(t){ta.value=t;up();});});
})();</script></body></html>`;
}

function statsPage(base, stats) {
  const q = stats.quota || {};
  const usagePct = Number(q.usage_pct || 0);
  const barW = Math.min(100, Math.max(usagePct > 0 ? 1 : 0, usagePct));
  const highPct = Number(q.high_watermark_pct ?? 75);
  const tgtPct = Number(q.target_pct ?? 65);
  const barColor = q.over_threshold ? "var(--danger)" : usagePct > tgtPct ? "var(--warn-line)" : "var(--ok)";
  const savedPct = stats.logical_bytes > 0 ? Math.max(0, Math.round((1 - stats.stored_kv_bytes / stats.logical_bytes) * 100)) : 0;
  const gzW = stats.logical_bytes > 0 ? Math.min(100, Math.max(2, (stats.stored_kv_bytes / stats.logical_bytes) * 100)) : 0;

  // Tiny inline SVG donut (permanent vs expiring vs burn)
  const total = Math.max(1, stats.paste_count || 0);
  const burn = stats.burn_after_read_count || 0;
  const exp = Math.max(0, (stats.expiring_count || 0) - burn);
  const perm = Math.max(0, (stats.paste_count || 0) - exp - burn);
  const c = 100; // pathLength=100
  const pPerm = (perm / total) * c;
  const pExp = (exp / total) * c;
  const pBurn = (burn / total) * c;

  const maxLarge = Math.max(1, ...(stats.largest || []).map((p) => p.kv_size || p.size || 0));
  const largestRows = (stats.largest || []).length
    ? stats.largest
        .map((p) => {
          const sz = p.kv_size ?? p.size ?? 0;
          const w = Math.max(2, Math.round((sz / maxLarge) * 100));
          const href = `${escapeHtml(base)}/${escapeHtml(p.id)}${MD_EXTS.has(p.ext) || CODE_EXTS.has(p.ext) ? `.${escapeHtml(p.ext)}` : ""}`;
          return `<tr><td><a href="${href}">${escapeHtml(p.id)}</a></td><td><span class="pill">${escapeHtml(p.ext)}</span></td><td class="muted">${escapeHtml(p.filename || "—")}</td><td class="num">${fmtBytes(sz)}<div class="mini"><i style="width:${w}%"></i></div></td></tr>`;
        })
        .join("")
    : `<tr><td colspan="4" class="muted">No pastes stored.</td></tr>`;

  const oldRows = (stats.oldest_permanent || []).length
    ? stats.oldest_permanent
        .map((p) => {
          const href = `${escapeHtml(base)}/${escapeHtml(p.id)}${MD_EXTS.has(p.ext) || CODE_EXTS.has(p.ext) ? `.${escapeHtml(p.ext)}` : ""}`;
          return `<tr><td><a href="${href}">${escapeHtml(p.id)}</a></td><td><span class="pill">${escapeHtml(p.ext)}</span></td><td class="muted" style="font-family:var(--mono)">${escapeHtml((p.created || "").slice(0, 10) || "—")}</td><td class="num">${fmtBytes(p.kv_size ?? p.size ?? 0)}</td></tr>`;
        })
        .join("")
    : `<tr><td colspan="4" class="muted">No permanent pastes.</td></tr>`;

  const lr = q.last_run;
  const lrText = lr
    ? `Last run ${escapeHtml(lr.ran_at)} &middot; status: <code>${escapeHtml(lr.status)}</code> &middot; deleted: ${lr.deleted_count ?? 0} (${fmtBytes(lr.freed_kv_bytes || 0)})`
    : `Next scheduled run: <code>${escapeHtml(q.cron || "0 3 * * *")}</code> UTC (pending first run)`;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Stats | ${SERVER_NAME}</title>
<style>${SHARED_CSS}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:14px}
.kpi{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:14px}
.kpi .lbl{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.kpi .val{font:700 22px/1.25 var(--mono);margin-top:4px}
.kpi .sub{font-size:11.5px;color:var(--muted);margin-top:2px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px;margin-bottom:14px}
.qbar{position:relative;height:12px;border-radius:99px;background:var(--soft);border:1px solid var(--line);margin:10px 0 8px;overflow:visible}
.qbar>i{display:block;height:100%;border-radius:99px}
.mk{position:absolute;top:-4px;bottom:-4px;width:2px;background:var(--muted);border-radius:1px}.mk.hi{background:var(--danger)}
.donut-row{display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.donut{width:88px;height:88px;flex:none;transform:rotate(-90deg)}
.leg{display:flex;flex-direction:column;gap:5px;font-size:12.5px}
.leg span{display:flex;align-items:center;gap:7px}.sw{width:10px;height:10px;border-radius:3px;display:inline-block}
h2{margin:0 0 8px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th,td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left}th{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
td.num{text-align:right;font-family:var(--mono);white-space:nowrap}
.mini{height:3px;background:var(--soft);border-radius:2px;margin-top:3px}.mini>i{display:block;height:100%;background:var(--accent);border-radius:2px}
tr:last-child td{border-bottom:0}</style></head>
<body>
<header class="nav"><a class="brand" href="/"><span class="dot"></span>${SERVER_NAME}</a><span class="pill">Stats</span><span class="sp"></span>
<a class="btn" href="/stats?format=json">View JSON</a><a class="btn" href="/health">Health</a><a class="btn pri" href="/web">New Paste</a></header>
<main class="wrap">
<section class="kpis">
  <div class="kpi"><div class="lbl">Pastes</div><div class="val">${stats.paste_count}</div><div class="sub">${stats.list_complete ? "complete scan" : "first 1,000 keys"}</div></div>
  <div class="kpi"><div class="lbl">Stored KV</div><div class="val">${fmtBytes(stats.stored_kv_bytes)}</div><div class="sub">${fmtBytes(stats.logical_bytes)} logical</div></div>
  <div class="kpi"><div class="lbl">Compression</div><div class="val">${savedPct}%</div><div class="sub">${stats.compressed_count} gzipped &middot; ratio ${stats.compression_ratio}</div></div>
  <div class="kpi"><div class="lbl">Quota Usage</div><div class="val">${usagePct}%</div><div class="sub">${fmtBytes(q.limit_bytes || 1e9)} limit</div></div>
</section>
<section class="card">
  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
    <h2 style="margin:0">KV Quota &amp; Self-Maintenance</h2>
    <span class="pill ${q.over_threshold ? "del" : "ok"}">${q.over_threshold ? "Over watermark" : "Healthy"}</span>
  </div>
  <div class="qbar"><i style="width:${barW}%;background:${barColor}"></i><span class="mk" style="left:${tgtPct}%" title="Target ${tgtPct}%"></span><span class="mk hi" style="left:${highPct}%" title="Evict above ${highPct}%"></span></div>
  <div class="muted" style="font-size:12px;display:flex;gap:12px;flex-wrap:wrap;justify-content:space-between">
    <span>Target: <b>${tgtPct}%</b> (${fmtBytes(q.target_bytes || 0)}) &middot; Evict above: <b>${highPct}%</b> (${fmtBytes(q.high_watermark_bytes || 0)})</span>
    <span>${lrText}</span>
  </div>
</section>
<div class="grid2">
  <section class="card"><h2>Retention Mix</h2>
    <div class="donut-row">
      <svg class="donut" viewBox="0 0 36 36" aria-label="Paste retention breakdown">
        <circle cx="18" cy="18" r="15.915" fill="none" stroke="var(--soft)" stroke-width="3.6"/>
        ${perm > 0 ? `<circle cx="18" cy="18" r="15.915" fill="none" stroke="var(--accent)" stroke-width="3.6" pathLength="100" stroke-dasharray="${pPerm} ${c}"/>` : ""}
        ${exp > 0 ? `<circle cx="18" cy="18" r="15.915" fill="none" stroke="var(--ok)" stroke-width="3.6" pathLength="100" stroke-dasharray="${pExp} ${c}" stroke-dashoffset="${-pPerm}"/>` : ""}
        ${burn > 0 ? `<circle cx="18" cy="18" r="15.915" fill="none" stroke="var(--warn-line)" stroke-width="3.6" pathLength="100" stroke-dasharray="${pBurn} ${c}" stroke-dashoffset="${-(pPerm + pExp)}"/>` : ""}
      </svg>
      <div class="leg">
        <span><i class="sw" style="background:var(--accent)"></i>Permanent: <b>${perm}</b></span>
        <span><i class="sw" style="background:var(--ok)"></i>Expiring (TTL): <b>${exp}</b></span>
        <span><i class="sw" style="background:var(--warn-line)"></i>Burn-after-read: <b>${burn}</b></span>
      </div>
    </div>
  </section>
  <section class="card"><h2>Gzip Footprint</h2>
    <div style="font-size:12.5px;margin-bottom:6px">Stored <b>${fmtBytes(stats.stored_kv_bytes)}</b> vs logical <b>${fmtBytes(stats.logical_bytes)}</b></div>
    <div class="qbar" style="margin:6px 0"><i style="width:${gzW}%;background:var(--accent)"></i></div>
    <div class="muted" style="font-size:12px">Records &ge; 512 B compress automatically via gzip when smaller. ${stats.compressed_count} of ${stats.paste_count} pastes currently compressed.</div>
  </section>
</div>
<div class="grid2">
  <section class="card"><h2>Largest Pastes</h2><table><thead><tr><th>ID</th><th>Ext</th><th>Filename</th><th style="text-align:right">KV Size</th></tr></thead><tbody>${largestRows}</tbody></table></section>
  <section class="card"><h2>Oldest Permanent</h2><table><thead><tr><th>ID</th><th>Ext</th><th>Created</th><th style="text-align:right">KV Size</th></tr></thead><tbody>${oldRows}</tbody></table></section>
</div>
</main></body></html>`;
}

function healthPage(base, info) {
  const mcpUrl = escapeHtml(info.mcp);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Health | ${SERVER_NAME}</title>
<style>${SHARED_CSS}
.hc{max-width:480px;margin:12vh auto;padding:28px;text-align:center}
.pulse{width:10px;height:10px;border-radius:99px;background:var(--ok);display:inline-block;box-shadow:0 0 0 4px var(--ok-bg)}
.hrow{display:flex;justify-content:center;align-items:center;gap:10px;margin-bottom:10px}
.kv{display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid var(--line);font-size:12.5px}.kv:last-child{border-bottom:0}</style></head>
<body>
<header class="nav"><a class="brand" href="/"><span class="dot"></span>${SERVER_NAME}</a><span class="pill">Health</span><span class="sp"></span><a class="btn" href="/health?format=json">View JSON</a><a class="btn" href="/stats">Stats</a></header>
<main class="card hc">
  <div class="hrow"><span class="pulse"></span><span class="pill ok">Operational</span><span class="pill">v${escapeHtml(info.version)}</span></div>
  <h1 style="margin:6px 0 18px;font-size:20px;letter-spacing:-.02em">${escapeHtml(info.service)}</h1>
  <div style="text-align:left;background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:4px 12px;margin-bottom:16px">
    <div class="kv"><span class="muted">Status</span><b>OK</b></div>
    <div class="kv"><span class="muted">MCP Endpoint</span><code style="font-size:11.5px;word-break:break-all">${mcpUrl}</code></div>
    <div class="kv"><span class="muted">Storage</span><span>Cloudflare KV (gzip)</span></div>
  </div>
  <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
    <button type="button" class="btn" data-copy="${mcpUrl}">Copy MCP URL</button>
    <a class="btn" href="/stats">Storage Stats</a>
    <a class="btn" href="/.well-known/mcp.json">mcp.json</a>
    <a class="btn pri" href="/web">New Paste</a>
  </div>
</main>${COPY_SCRIPT}</body></html>`;
}

function errorPage(status, message) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${status} | ${SERVER_NAME}</title>
<style>${SHARED_CSS}.ec{max-width:460px;margin:14vh auto;padding:28px;text-align:center}.ec h1{margin:0 0 8px;font:700 42px/1 var(--mono);color:var(--muted)}.ec pre{margin:0 0 18px;font:13px/1.5 var(--mono);white-space:pre-wrap;color:var(--fg)}</style></head>
<body><main class="card ec"><h1>${status}</h1><pre>${escapeHtml(message)}</pre><div style="display:flex;gap:8px;justify-content:center"><a class="btn" href="/">Home</a><a class="btn pri" href="/web">New Paste</a></div></main></body></html>`;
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
    diff_url: { type: ["string", "null"] },
    resource_uri: { type: "string" },
    ext: { type: "string" },
    size: { type: "integer" },
    created: { type: "string" },
    updated: { type: ["string", "null"] },
    rev: { type: "integer" },
    history_count: { type: "integer" },
    filename: { type: ["string", "null"] },
    has_delete_token: { type: "boolean" },
    burn_after_read: { type: "boolean" },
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
      "Store text (markdown, code, notes, logs) compressed in KV and return shareable URLs. Supports optional expiry (ttl_seconds), burn_after_read (auto-deletes on first read, defaults to 24h TTL), and delete_token.",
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
          description: "Optional expiry in seconds (min 60). Omit for permanent (or 24h if burn_after_read=true).",
        },
        burn_after_read: {
          type: "boolean",
          description: "If true, paste is deleted from storage immediately upon first read.",
        },
        delete_token: {
          type: "string",
          description: "Optional secret required later for updating or deleting this paste (stored SHA-256 hashed).",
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
      "Fetch a paste by id. format='raw' (default) returns text (supports 1-based start_line/end_line); format='markdown' returns HTML; format='info' returns metadata (safe on burn pastes, never burns); format='history' lists revisions; format='diff' returns unified diff.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Paste id, e.g. 'kd8d0'." },
        format: {
          type: "string",
          enum: ["raw", "markdown", "info", "history", "diff"],
          description: "Output format (default raw).",
        },
        rev: {
          type: "integer",
          minimum: 1,
          description: "Optional revision number for raw/markdown, or base revision to compare against current for format='diff'.",
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based starting line (format='raw').",
        },
        end_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based inclusive ending line (format='raw').",
        },
      },
      required: ["id"],
    },
    annotations: {
      title: "Read paste",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "update_paste",
    title: "Update paste",
    description:
      "Update an existing paste in place while keeping the same id and URL. Supports full replacement, line-range patching (start_line/end_line + content), restoring a previous revision (restore_rev), or metadata updates. Records compact reverse-patch history (up to 10 revisions / 128 KiB).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Paste id to update." },
        content: { type: "string", description: "Replacement text (or replacement lines when start_line is set)." },
        start_line: { type: "integer", minimum: 1, description: "Optional 1-based start line for in-place line-range patch." },
        end_line: { type: "integer", minimum: 1, description: "Optional 1-based inclusive end line for line-range patch (defaults to start_line)." },
        restore_rev: { type: "integer", minimum: 1, description: "Optional revision number to restore as the new current version." },
        save_history: { type: "boolean", description: "Save reverse patch to revision history (default true)." },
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
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "append_paste",
    title: "Append to paste",
    description:
      "Append text to an existing paste (ideal for streaming logs or multi-step agent reports) without re-uploading the whole document. Saves a tiny reverse patch in history.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Paste id." },
        content: { type: "string", description: "Text to append." },
        separator: { type: "string", description: "Inserted between existing and appended text (default '\\n')." },
        save_history: { type: "boolean", description: "Save reverse patch to revision history (default true)." },
        delete_token: { type: "string", description: "Delete token if the paste is protected." },
      },
      required: ["id", "content"],
    },
    outputSchema: PASTE_INFO_SCHEMA,
    annotations: {
      title: "Append to paste",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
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
      "List stored pastes newest-first with metadata (id, url, view_url, ext, size, kv_size, rev, burn_after_read, created, updated, filename). Supports ext/query filters, cursor pagination, and include_stats for KV storage usage.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max entries (default 20)." },
        cursor: { type: "string", description: "Pagination cursor from a previous call." },
        ext: { type: "string", description: "Optional extension filter (e.g. 'md', 'js')." },
        query: { type: "string", description: "Optional case-insensitive filter matching id, filename, or ext." },
        include_stats: { type: "boolean", description: "If true, include KV storage and gzip compression stats." },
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
              kv_size: { type: ["integer", "null"] },
              gz: { type: "boolean" },
              rev: { type: "integer" },
              burn_after_read: { type: "boolean" },
              created: { type: ["string", "null"] },
              updated: { type: ["string", "null"] },
              expires_at: { type: ["string", "null"] },
              filename: { type: ["string", "null"] },
            },
            required: ["id", "url", "ext"],
          },
        },
        cursor: { type: ["string", "null"] },
        list_complete: { type: "boolean" },
        stats: { type: "object" },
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
  {
    name: "prune_pastes",
    title: "Prune old/large pastes",
    description:
      "Reclaim KV storage by finding/deleting unprotected pastes matching older_than_days, larger_than_bytes, ext, or enforce_quota=true (evicts oldest entries down to target % when over high-watermark, default 75% -> 65%). Defaults to dry_run=true.",
    inputSchema: {
      type: "object",
      properties: {
        dry_run: { type: "boolean", description: "If true (default), only report matching candidates and bytes that would be freed." },
        enforce_quota: { type: "boolean", description: "If true, run quota-based self-maintenance (evict oldest when KV usage exceeds high watermark, default 75% of 1 GB)." },
        older_than_days: { type: "number", minimum: 0.001, description: "Match pastes not updated/created within this many days." },
        larger_than_bytes: { type: "integer", minimum: 1, description: "Match pastes with logical size >= this many bytes." },
        ext: { type: "string", description: "Optional extension filter (e.g. 'log', 'txt')." },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        dry_run: { type: "boolean" },
        status: { type: "string" },
        usage_pct: { type: "number" },
        matched_count: { type: "integer" },
        deleted_count: { type: "integer" },
        freed_raw_bytes: { type: "integer" },
        freed_kv_bytes: { type: "integer" },
        skipped_protected: { type: "integer" },
        truncated: { type: "boolean" },
        candidates: { type: "array" },
      },
      required: ["dry_run", "matched_count", "deleted_count", "freed_kv_bytes"],
    },
    annotations: {
      title: "Prune old/large pastes",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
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
    arguments: [{ name: "id", description: "Paste id (e.g. 'kd8d0').", required: true }],
  },
];

const MCP_INSTRUCTIONS = `cf-pastebin: an MCP-first pastebin for sharing text.
- Create: call create_paste (ext='md' for reports/notes; burn_after_read=true for secrets).
- Revise: prefer update_paste (supports start_line/end_line patches & restore_rev) or append_paste over creating duplicates.
- History/Diff: use read_paste with format='history' or format='diff' (optional rev).
- Storage hygiene: call list_pastes(include_stats=true) to monitor KV size and prune_pastes(dry_run=true) before deleting old/large pastes.`;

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

function computeDiffForRec(rec, revParam) {
  const currentRev = rec.rev || 1;
  const history = Array.isArray(rec.history) ? rec.history : [];
  if (history.length === 0) {
    throw Object.assign(new Error(`no revision history for paste ${rec.id}`), { status: 404 });
  }
  const baseRev = revParam != null ? Math.floor(Number(revParam)) : history[history.length - 1].rev;
  const older = reconstructRevision(rec, baseRev);
  return unifiedDiff(
    older.content,
    rec.content,
    `${rec.id} (rev ${older.rev})`,
    `${rec.id} (rev ${currentRev})`,
  );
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
        burn: Boolean(a.burn_after_read),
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
      if (format === "history") {
        return toolJson({ id: rec.id, current_rev: rec.rev || 1, revisions: listRevisions(rec) });
      }
      if (format === "diff") {
        return { content: [{ type: "text", text: computeDiffForRec(rec, a.rev) }] };
      }

      const target = a.rev != null ? reconstructRevision(rec, Math.floor(Number(a.rev))) : rec;
      const shouldBurn = Boolean(rec.burn) && a.rev == null;
      if (shouldBurn) {
        await kv(env).delete(KV_PREFIX + id);
      }

      if (format === "markdown") {
        return { content: [{ type: "text", text: renderMarkdown(target.content) }] };
      }
      if (a.start_line !== undefined || a.end_line !== undefined) {
        return { content: [{ type: "text", text: sliceLines(target.content, a.start_line, a.end_line) }] };
      }
      return { content: [{ type: "text", text: target.content }] };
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
        startLine: a.start_line,
        endLine: a.end_line,
        restoreRev: a.restore_rev,
        saveHistory: a.save_history !== false,
      });
      return toolJson(pasteInfo(rec, base, false));
    }
    case "append_paste": {
      if (!rateLimit(`create:${ip}`, 60, 60_000)) {
        return toolError("rate limit exceeded");
      }
      const id = normalizeId(a.id);
      if (!id) return toolError(`invalid paste id: ${a.id}`);
      const rec = await appendPaste(env, id, {
        content: a.content,
        separator: a.separator,
        deleteToken: a.delete_token,
        saveHistory: a.save_history !== false,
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
      const { items, cursor, listComplete, stats } = await listPastesSorted(env, {
        limit: a.limit,
        cursor: a.cursor,
        ext: a.ext,
        query: a.query,
        includeStats: Boolean(a.include_stats),
      });
      const pastes = items.map((p) => ({
        ...p,
        url: `${base}/${p.id}`,
        view_url: viewUrl(base, p.id, p.ext),
        resource_uri: `paste://${p.id}`,
      }));
      return toolJson({ pastes, cursor, list_complete: listComplete, ...(stats ? { stats } : {}) });
    }
    case "prune_pastes": {
      const dryRun = a.dry_run !== false;
      if (!dryRun && !rateLimit(`delete:${ip}`, 120, 60_000)) {
        return toolError("rate limit exceeded");
      }
      if (a.enforce_quota) {
        const report = await runMaintenance(env, { dryRun, persist: !dryRun });
        return toolJson(report);
      }
      const result = await prunePastes(env, {
        dryRun,
        olderThanDays: a.older_than_days,
        largerThanBytes: a.larger_than_bytes,
        ext: a.ext,
      });
      return toolJson(result);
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
          description: `Paste ${p.id} (${p.size ?? "?"} bytes${p.burn_after_read ? ", burn-after-read" : ""}, created ${p.created || "?"})`,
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
      if (rec.burn) await kv(env).delete(KV_PREFIX + id);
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
                text: `Call read_paste with id="${args.id}" and format="info" first (safe on burn-after-read pastes), then read its content (using start_line/end_line if large) and provide a concise summary.`,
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
  const burn = parseBoolParam(url.searchParams.get("burn") || url.searchParams.get("burn_after_read"));
  const deleteToken =
    request.headers.get("X-Delete-Token") || url.searchParams.get("delete_token") || undefined;
  const { rec } = await createPaste(env, { content, ext, ttl, deleteToken, filename, burn });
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
  const url = new URL(request.url);
  const rec = await loadPaste(env, id);
  if (!rec) {
    if (ext && MD_EXTS.has(ext.toLowerCase())) {
      return html(errorPage(404, `Paste not found: ${id}`), 404);
    }
    return text("Not Found\n", 404);
  }
  const base = baseUrl(request, env);
  const e = (ext || "").toLowerCase();

  // ?versions=1 -> revision list JSON (never burns)
  if (parseBoolParam(url.searchParams.get("versions"))) {
    return json({ id: rec.id, current_rev: rec.rev || 1, revisions: listRevisions(rec) });
  }

  const revParam = url.searchParams.get("rev");
  const hasRev = revParam != null && revParam !== "";

  // /<id>.diff -> unified diff if history exists (or ?rev= is set) unless paste itself is a .diff file without ?rev=
  if (e === "diff" && (hasRev || (rec.ext !== "diff" && rec.history?.length))) {
    const diffText = computeDiffForRec(rec, hasRev ? Number(revParam) : undefined);
    const accept = (request.headers.get("Accept") || "").toLowerCase();
    const rawWanted = url.searchParams.get("format") === "raw" || accept === "text/plain";
    const diffHeaders = {
      "Cache-Control": "no-cache",
      Link: mcpLinkHeader(base, `<${base}/${rec.id}>; rel="alternate"; type="text/plain"`),
    };
    if (rawWanted) return text(diffText, 200, diffHeaders);
    return html(
      renderCodePage(base, rec, {
        langOverride: "diff",
        contentOverride: diffText,
        titleOverride: `${rec.id}.diff`,
        revLabel: `diff -> r${rec.rev || 1}`,
      }),
      200,
      diffHeaders,
    );
  }

  const target = hasRev ? reconstructRevision(rec, Math.floor(Number(revParam))) : rec;
  const revLabel = `r${target.rev || 1}`;
  const isHead = request.method === "HEAD";
  const shouldBurn = Boolean(rec.burn) && !hasRev && !isHead;

  if (shouldBurn) {
    await kv(env).delete(KV_PREFIX + id);
    const burnHeaders = {
      "Cache-Control": "no-store",
      "X-Paste-Burned": "true",
      "X-Paste-Rev": String(target.rev || 1),
      Link: mcpLinkHeader(base),
    };
    if (e === "raw") return text(target.content, 200, burnHeaders);
    if (MD_EXTS.has(e)) return html(renderMarkdownPage(base, rec, { contentOverride: target.content, burned: true, revLabel }), 200, burnHeaders);
    if (CODE_EXTS.has(e)) return html(renderCodePage(base, rec, { contentOverride: target.content, burned: true, revLabel }), 200, burnHeaders);
    if (FORMAT_EXTS[e]) {
      return new Response(target.content, {
        status: 200,
        headers: { "Content-Type": FORMAT_EXTS[e], "X-Content-Type-Options": "nosniff", ...CORS, ...burnHeaders },
      });
    }
    return text(target.content, 200, burnHeaders);
  }

  const variant = hasRev ? `${e || "raw"}-r${target.rev}` : e || "raw";
  const etag = makeEtag(rec, variant);
  const baseHeaders = {
    "Cache-Control": rec.burn ? "no-store" : "public, max-age=60",
    ETag: etag,
    "X-Paste-Rev": String(target.rev || 1),
    Link: mcpLinkHeader(base, `<${base}/${rec.id}>; rel="alternate"; type="text/plain"`),
  };

  return respondWithEtag(request, etag, { "Cache-Control": baseHeaders["Cache-Control"] }, () => {
    if (e === "raw") return text(target.content, 200, baseHeaders);
    if (MD_EXTS.has(e)) return html(renderMarkdownPage(base, rec, { contentOverride: target.content, revLabel }), 200, baseHeaders);
    if (CODE_EXTS.has(e)) return html(renderCodePage(base, rec, { contentOverride: target.content, revLabel }), 200, baseHeaders);
    if (FORMAT_EXTS[e]) {
      return new Response(target.content, {
        status: 200,
        headers: {
          "Content-Type": FORMAT_EXTS[e],
          "X-Content-Type-Options": "nosniff",
          ...CORS,
          ...baseHeaders,
        },
      });
    }
    return text(target.content, 200, baseHeaders);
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
  let burn = false;
  if (ct.includes("application/json")) {
    const body = await request.json().catch(() => ({}));
    content = body.content || "";
    ext = body.ext;
    filename = body.filename || undefined;
    ttl = body.ttl ?? body.ttl_seconds;
    deleteToken = body.delete_token || undefined;
    burn = parseBoolParam(body.burn || body.burn_after_read);
  } else {
    const form = await request.formData();
    content = String(form.get("content") || "");
    ext = form.get("ext") ? String(form.get("ext")) : undefined;
    filename = form.get("filename") ? String(form.get("filename")) : undefined;
    ttl = form.get("ttl") ? String(form.get("ttl")) : undefined;
    deleteToken = form.get("delete_token") ? String(form.get("delete_token")) : undefined;
    burn = parseBoolParam(form.get("burn"));
  }
  try {
    const resolvedExt = inferExt({ explicitExt: ext, filename });
    const { rec } = await createPaste(env, { content, ext: resolvedExt, ttl, filename, deleteToken, burn });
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

      // --- Discovery, health & stats --------------------------------
      if (path === "/.well-known/mcp.json" || path === "/.well-known/mcp") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return text("Method Not Allowed\n", 405, { Allow: "GET, HEAD, OPTIONS" });
        }
        const base = baseUrl(request, env);
        return prettyJson(serverDiscoveryCard(base), 200, {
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
        const info = { ok: true, service: SERVER_NAME, version: SERVER_VERSION, mcp: `${base}/mcp` };
        if (wantsHtml(request, url)) {
          return html(healthPage(base, info), 200, { Link: mcpLinkHeader(base) });
        }
        return prettyJson(info, 200, { Link: mcpLinkHeader(base) });
      }

      if (path === "/stats") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return text("Method Not Allowed\n", 405, { Allow: "GET, HEAD, OPTIONS" });
        }
        const base = baseUrl(request, env);
        const { stats } = await listPastesSorted(env, { limit: 1, includeStats: true });
        if (wantsHtml(request, url)) {
          return html(statsPage(base, stats), 200, { Link: mcpLinkHeader(base) });
        }
        return prettyJson(stats, 200, { Link: mcpLinkHeader(base) });
      }

      // --- home / docs ----------------------------------------------
      if (path === "/" || path === "") {
        if (request.method === "GET" || request.method === "HEAD") {
          const base = baseUrl(request, env);
          const accept = (request.headers.get("Accept") || "").toLowerCase();
          const headers = { Link: mcpLinkHeader(base) };
          if (accept.includes("application/json")) {
            return prettyJson(serverDiscoveryCard(base), 200, { ...headers, "Cache-Control": "public, max-age=60" });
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
      if (status === 404) return text(err.message + "\n", 404);
      if (status === 503) return text(err.message + "\n", 503);
      return text(`Internal Server Error: ${err?.message || err}\n`, 500);
    }
  },
  async scheduled(event, env, ctx) {
    const task = runMaintenance(env, { dryRun: false, persist: true }).then((report) => {
      console.log(JSON.stringify({ type: "kv_maintenance", cron: event?.cron || null, ...report }));
    });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
    else await task;
  },
};
