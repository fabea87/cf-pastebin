// Smoke tests: runs the worker against an in-memory KV, no Cloudflare needed.
//   node test/smoke.mjs
import worker from "../src/index.js";

class FakeKV {
  constructor() {
    this.store = new Map();
  }
  async get(key) {
    return this.store.has(key) ? this.store.get(key).value : null;
  }
  async put(key, value, opts = {}) {
    this.store.set(key, { value, metadata: opts.metadata || null });
  }
  async delete(key) {
    this.store.delete(key);
  }
  async list({ prefix = "", limit = 1000, cursor } = {}) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = keys.slice(start, start + limit);
    return {
      keys: page.map((name) => ({ name, metadata: this.store.get(name).metadata })),
      list_complete: start + limit >= keys.length,
      cursor: start + limit < keys.length ? String(start + limit) : undefined,
    };
  }
}

const env = { PASTES: new FakeKV() };
const BASE = "https://paste.example";

async function call(path, init = {}) {
  const req = new Request(BASE + path, init);
  return worker.fetch(req, env, { waitUntil() {} });
}

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name} ${extra}`);
  }
}

console.log("== create / read ==");
function firstUrl(body) {
  return body.trim().split("\n")[0];
}
function pasteId(body) {
  return firstUrl(body).split("/").pop().replace(/\.md$/, "");
}

let res = await call("/", { method: "POST", body: "hello world" });
check("POST / -> 201", res.status === 201, `got ${res.status}`);
const bodyText = await res.text();
const lines = bodyText.trim().split("\n");
const id = pasteId(bodyText);
check("body is raw url then md url", lines.length === 2 && lines[0] === `${BASE}/${id}` && lines[1] === `${BASE}/${id}.md`, bodyText);
check("md url header", res.headers.get("X-Paste-Md-Url") === `${BASE}/${id}.md`, res.headers.get("X-Paste-Md-Url") || "");
check("X-Paste-Id header", res.headers.get("X-Paste-Id") === id);

res = await call(`/${id}`);
check("GET /<id> -> 200 text/plain", res.status === 200 && (await res.text()) === "hello world");

res = await call(`/raw/${id}`);
check("GET /raw/<id> -> raw", (await res.text()) === "hello world");

console.log("== markdown ==");
res = await call("/?ext=md", {
  method: "POST",
  body: "# Title\n\nHello **world**\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) [ok](https://example.com)",
});
const mdId = pasteId(await res.text());
res = await call(`/${mdId}.md`);
let body = await res.text();
check("md -> html", res.status === 200 && res.headers.get("content-type").startsWith("text/html"));
check("md renders heading", body.includes("<h1>Title</h1>"));
check("md renders bold", body.includes("<strong>world</strong>"));
check("md escapes raw html", !body.includes("<script>alert(1)</script>") && body.includes("&lt;script&gt;"));
check("md blocks javascript: url", !body.includes('href="javascript:'));
check("md external link ok", body.includes('href="https://example.com"'));

res = await call(`/${mdId}`);
check("raw of md paste stays raw", (await res.text()).startsWith("# Title"));

console.log("== code highlighting ==");
res = await call("/?ext=js", { method: "POST", body: "const a = 1 < 2;\nconsole.log(a);" });
const jsId = pasteId(await res.text());
res = await call(`/${jsId}.js`);
body = await res.text();
check("code ext -> html", res.status === 200 && res.headers.get("content-type").startsWith("text/html"));
check("code is escaped", body.includes("1 &lt; 2"));
check("code has hljs lang", body.includes('class="language-javascript"'));
check("code page links raw", body.includes(`href="${BASE}/${jsId}"`));

console.log("== format exts ==");
res = await call("/?ext=txt", { method: "POST", body: "plain text" });
const txtId = pasteId(await res.text());
res = await call(`/${txtId}.txt`);
check("txt -> text/plain", res.headers.get("content-type").startsWith("text/plain"));

res = await call("/?ext=csv", { method: "POST", body: "a,b\n1,2\n" });
const csvId = pasteId(await res.text());
res = await call(`/${csvId}.csv`);
check("csv -> text/csv", res.headers.get("content-type").startsWith("text/csv"));

res = await call(`/${txtId}.unknownext`);
check("unknown ext -> text/plain raw", (await res.text()) === "plain text");

console.log("== errors ==");
res = await call("/", { method: "POST", body: "" });
check("empty paste -> 400", res.status === 400, `got ${res.status}`);

res = await call("/", { method: "POST", body: "x".repeat(393217) });
check("too large -> 413", res.status === 413, `got ${res.status}`);

res = await call("/zzzzz");
check("missing paste -> 404", res.status === 404);

console.log("== delete ==");
res = await call(`/${id}`, { method: "DELETE" });
check("DELETE -> 200", res.status === 200);
res = await call(`/${id}`);
check("after delete -> 404", res.status === 404);

res = await call("/?ext=txt", {
  method: "POST",
  body: "secret",
  headers: { "X-Delete-Token": "tok123" },
});
const tokId = pasteId(await res.text());
res = await call(`/${tokId}`, { method: "DELETE" });
check("delete without token -> 403", res.status === 403, `got ${res.status}`);
res = await call(`/${tokId}`, { method: "DELETE", headers: { "X-Delete-Token": "tok123" } });
check("delete with token -> 200", res.status === 200);

console.log("== ttl validation ==");
res = await call("/?ttl=5", { method: "POST", body: "x" });
check("ttl < 60 -> 400", res.status === 400, `got ${res.status}`);
res = await call("/?ttl=3600", { method: "POST", body: "x" });
check("ttl 3600 -> 201", res.status === 201, `got ${res.status}`);

console.log("== web form ==");
res = await call("/web", { headers: { Accept: "text/html" } });
check("GET /web -> 200 html", res.status === 200 && (await res.text()).includes("<textarea"));
const form = new FormData();
form.set("content", "# Hi\n\nfrom the form");
form.set("ext", "md");
res = await call("/web", { method: "POST", body: form });
check("POST /web -> 303", res.status === 303, `got ${res.status}`);
const loc = res.headers.get("location");
check("redirect to /<id>.md", /^\/[a-z0-9]{5}\.md$/.test(loc || ""), loc || "");

console.log("== home ==");
res = await call("/", { headers: { Accept: "text/html" } });
body = await res.text();
check(
  "home is MCP first",
  body.indexOf("MCP") > -1 && body.indexOf("MCP") < body.indexOf("API USAGE"),
);
check("home embeds curl examples", body.includes("curl --data-binary @notes.md") && body.includes("curl -X DELETE"));
check("home html", res.status === 200 && body.includes("API USAGE") && body.includes("/mcp"));
check("home shows <id> literally", body.includes("GET ") && body.includes("&lt;id&gt;") && !body.includes("&amp;lt;") && !body.includes("&amp;gt;"));

console.log("== MCP ==");
let rpcId = 0;
async function mcp(method, params, extra = {}) {
  const payload = { jsonrpc: "2.0", method, ...(extra.notification ? {} : { id: ++rpcId }), ...(params ? { params } : {}) };
  const r = await call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(payload),
  });
  const txt = await r.text();
  return { status: r.status, body: txt ? JSON.parse(txt) : null };
}

let r = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
check("initialize", r.status === 200 && r.body.result.protocolVersion === "2025-06-18");
check("capabilities tools", Boolean(r.body.result.capabilities.tools));

r = await mcp("notifications/initialized", null, { notification: true });
check("notification -> 202", r.status === 202, `got ${r.status}`);

r = await mcp("tools/list");
const toolNames = r.body.result.tools.map((t) => t.name);
check("tools/list has 4 tools", ["create_paste", "read_paste", "delete_paste", "list_pastes"].every((n) => toolNames.includes(n)), toolNames.join(","));

r = await mcp("tools/call", { name: "create_paste", arguments: { content: "# Agent\n\nwritten by MCP", ext: "md" } });
const created = JSON.parse(r.body.result.content[0].text);
check("create_paste", Boolean(created.id) && created.url.startsWith(BASE), JSON.stringify(created));

r = await mcp("tools/call", { name: "read_paste", arguments: { id: created.id } });
check("read_paste raw", r.body.result.content[0].text === "# Agent\n\nwritten by MCP");

r = await mcp("tools/call", { name: "read_paste", arguments: { id: created.id, format: "markdown" } });
check("read_paste markdown", r.body.result.content[0].text.includes("<h1>Agent</h1>"));

r = await mcp("tools/call", { name: "read_paste", arguments: { id: created.id, format: "info" } });
check("read_paste info", JSON.parse(r.body.result.content[0].text).ext === "md");

r = await mcp("tools/call", { name: "list_pastes", arguments: { limit: 100 } });
const listed = JSON.parse(r.body.result.content[0].text);
check("list_pastes", listed.pastes.some((p) => p.id === created.id), JSON.stringify(listed));
check(
  "list_pastes sorted newest first",
  listed.pastes.every((p, i, arr) => i === 0 || String(arr[i - 1].created) >= String(p.created)),
);

r = await mcp("resources/read", { uri: `paste://${created.id}` });
check("resources/read", r.body.result.contents[0].text.startsWith("# Agent"));

r = await mcp("resources/templates/list");
check("resource template", r.body.result.resourceTemplates[0].uriTemplate === "paste://{id}");

r = await mcp("tools/call", { name: "delete_paste", arguments: { id: created.id } });
check("delete_paste", JSON.parse(r.body.result.content[0].text).deleted === true);

r = await mcp("tools/call", { name: "read_paste", arguments: { id: created.id } });
check("read after delete -> isError", r.body.result.isError === true);

r = await mcp("bogus/method");
check("unknown method -> -32601", r.body.error.code === -32601);

r = await mcp("tools/call", { name: "nope", arguments: {} });
check("unknown tool -> -32602", r.body.error.code === -32602);

// batch
res = await call("/mcp", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]),
});
const batch = await res.json();
check("batch requests", Array.isArray(batch) && batch.length === 2);

console.log("== dynamic base url ==");
res = await worker.fetch(new Request("https://paste.my-domain.test/"), env, {});
body = await res.text();
check(
  "home links use request host",
  body.includes("https://paste.my-domain.test/web") && !body.includes("paste.example"),
);
res = await worker.fetch(
  new Request("https://paste.my-domain.test/", { method: "POST", body: "x" }),
  env,
  {},
);
check(
  "create returns request host",
  (await res.text()).trim().startsWith("https://paste.my-domain.test/"),
);
res = await worker.fetch(
  new Request("https://paste.my-domain.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_paste", arguments: { content: "host test" } },
    }),
  }),
  env,
  {},
);
check(
  "mcp urls use request host",
  JSON.parse((await res.json()).result.content[0].text).url.startsWith("https://paste.my-domain.test/"),
);

const env2 = { PASTES: env.PASTES, PUBLIC_BASE_URL: "https://paste.acme.dev/" };
res = await worker.fetch(new Request("https://cf-pastebin.workers.dev/", { method: "POST", body: "x" }), env2, {});
check("PUBLIC_BASE_URL override", (await res.text()).trim().startsWith("https://paste.acme.dev/"));
res = await worker.fetch(new Request("https://cf-pastebin.workers.dev/", { headers: { Accept: "text/html" } }), env2, {});
check("override applied to pages", (await res.text()).includes("https://paste.acme.dev/web"));

console.log("== discovery & content negotiation ==");
res = await call("/.well-known/mcp.json");
const card = await res.json();
check("well-known mcp card", res.status === 200 && card.mcp.endpoint === `${BASE}/mcp` && card.tools.length === 5);

res = await call("/llms.txt");
body = await res.text();
check("llms.txt", res.status === 200 && res.headers.get("content-type").startsWith("text/markdown") && body.includes("update_paste"));

res = await call("/health");
const health = await res.json();
check("health endpoint", res.status === 200 && health.ok === true && health.version === "1.1.0");

res = await call("/", { headers: { Accept: "application/json" } });
check("GET / Accept: json", res.status === 200 && (await res.json()).name === "cf-pastebin");

res = await call("/", { headers: { Accept: "text/markdown" } });
check("GET / Accept: markdown", res.status === 200 && (await res.text()).includes("# cf-pastebin"));

res = await call("/", { headers: { Accept: "text/html" } });
check("Link rel=mcp header", (res.headers.get("link") || "").includes(`rel="mcp"`));

console.log("== etag, head, ext inference, content-length ==");
res = await call("/", {
  method: "POST",
  body: "# Auto",
  headers: { "X-Filename": "report.md" },
});
const autoView = res.headers.get("X-Paste-View-Url");
const autoId = res.headers.get("X-Paste-Id");
check("auto ext from X-Filename", autoView === `${BASE}/${autoId}.md`, autoView || "");

res = await call(`/${autoId}`);
const etag = res.headers.get("ETag");
check("GET /<id> returns ETag", Boolean(etag));
res = await call(`/${autoId}`, { headers: { "If-None-Match": etag } });
check("If-None-Match -> 304", res.status === 304, `got ${res.status}`);

res = await call(`/raw/${autoId}`, { method: "HEAD" });
check("HEAD /raw/<id> -> 200", res.status === 200, `got ${res.status}`);

res = await call("/", {
  method: "POST",
  body: "tiny",
  headers: { "Content-Length": "999999" },
});
check("Content-Length fast reject -> 413", res.status === 413, `got ${res.status}`);

console.log("== hashed & legacy delete tokens ==");
res = await call("/?ext=txt", {
  method: "POST",
  body: "hashed secret",
  headers: { "X-Delete-Token": "my-secret" },
});
const hashId = pasteId(await res.text());
const storedRaw = JSON.parse(await env.PASTES.get("p:" + hashId));
check("delete token stored hashed", !storedRaw.deleteToken && typeof storedRaw.deleteTokenHash === "string" && storedRaw.deleteTokenHash.length === 64);
res = await call(`/${hashId}`, { method: "DELETE", headers: { "X-Delete-Token": "wrong" } });
check("wrong token -> 403", res.status === 403);
res = await call(`/${hashId}`, { method: "DELETE", headers: { "X-Delete-Token": "my-secret" } });
check("correct hashed token -> 200", res.status === 200);

await env.PASTES.put(
  "p:leg01",
  JSON.stringify({ v: 1, id: "leg01", content: "legacy", ext: "txt", created: "2025-01-01T00:00:00.000Z", size: 6, deleteToken: "oldtok" }),
  { metadata: { ext: "txt", created: "2025-01-01T00:00:00.000Z", size: 6, filename: "" } },
);
res = await call("/leg01", { method: "DELETE", headers: { "X-Delete-Token": "bad" } });
check("legacy token wrong -> 403", res.status === 403);
res = await call("/leg01", { method: "DELETE", headers: { "X-Delete-Token": "oldtok" } });
check("legacy token ok -> 200", res.status === 200);

console.log("== MCP v2 features ==");
res = await call("/mcp", {
  method: "POST",
  headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "1999-01-01" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
});
check("unsupported MCP-Protocol-Version -> 400", res.status === 400, `got ${res.status}`);

res = await call("/mcp", {
  method: "POST",
  headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
});
check("echoes MCP-Protocol-Version", res.headers.get("MCP-Protocol-Version") === "2025-11-25");

r = await mcp("tools/list");
const tools = r.body.result.tools;
const createTool = tools.find((t) => t.name === "create_paste");
check("tools include update_paste + annotations + outputSchema", tools.some((t) => t.name === "update_paste") && createTool.annotations.readOnlyHint === false && Boolean(createTool.outputSchema));

r = await mcp("tools/call", {
  name: "create_paste",
  arguments: { content: "line1\nline2\nline3\nline4", filename: "sample.log", delete_token: "utok" },
});
const upRec = r.body.result.structuredContent;
check("create_paste returns structuredContent & view_url", Boolean(upRec?.id) && upRec.resource_uri === `paste://${upRec.id}` && upRec.ext === "log");

r = await mcp("tools/call", {
  name: "read_paste",
  arguments: { id: upRec.id, start_line: 2, end_line: 3 },
});
check("read_paste line slicing", r.body.result.content[0].text === "line2\nline3", JSON.stringify(r.body.result.content[0].text));

r = await mcp("tools/call", {
  name: "read_paste",
  arguments: { id: upRec.id, format: "info" },
});
check("read_paste info has line_count", r.body.result.structuredContent.line_count === 4);

r = await mcp("tools/call", {
  name: "update_paste",
  arguments: { id: upRec.id, content: "# Updated", ext: "md" },
});
check("update_paste without token -> isError", r.body.result.isError === true);

r = await mcp("tools/call", {
  name: "update_paste",
  arguments: { id: upRec.id, content: "# Updated", ext: "md", delete_token: "utok" },
});
const afterUp = r.body.result.structuredContent;
check("update_paste updates in place", afterUp.id === upRec.id && afterUp.rev === 2 && afterUp.ext === "md" && afterUp.view_url === `${BASE}/${upRec.id}.md`);

r = await mcp("tools/call", { name: "list_pastes", arguments: { ext: "md", query: "sample" } });
const filtered = r.body.result.structuredContent;
check("list_pastes filters by ext & query", filtered.pastes.length === 1 && filtered.pastes[0].id === upRec.id, JSON.stringify(filtered));

r = await mcp("tools/call", { name: "list_pastes", arguments: { limit: 1 } });
const page1 = r.body.result.structuredContent;
check("list_pastes offset cursor pagination", page1.pastes.length === 1 && !page1.list_complete && page1.cursor.startsWith("off:"));

r = await mcp("resources/read", { uri: `paste://${upRec.id}.md` });
check("resources/read .md -> html", r.body.result.contents[0].mimeType === "text/html" && r.body.result.contents[0].text.includes("<h1>Updated</h1>"));

r = await mcp("prompts/list");
check("prompts/list non-empty", r.body.result.prompts.length === 2);

r = await mcp("prompts/get", { name: "inspect_paste", arguments: { id: upRec.id } });
check("prompts/get inspect_paste", r.body.result.messages[0].content.text.includes(upRec.id));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
