import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "server", "index.mjs");

const EXPECTED_TOOLS = ["wp_site_audit", "wp_list_content", "wp_get_content", "wp_list_taxonomies", "wp_create_draft", "wp_update_draft"];
const USER = "editor";
const PASS_SPACED = "abcd EFGH 1234 ijkl MNOP 5678";
const PASS = PASS_SPACED.replace(/\s+/g, "");
const GOOD_AUTH = "Basic " + Buffer.from(USER + ":" + PASS).toString("base64");

// ---------- Mock WordPress REST API v2 ----------
const calls = [];
const items = {
  posts: {
    10: { id: 10, slug: "hello-world", status: "publish", link: "https://example.test/hello-world/", modified_gmt: "2026-12-01T10:00:00", title: { raw: "Hello World", rendered: "Hello World" }, excerpt: { raw: "", rendered: "<p>Welcome &amp; enjoy</p>" }, content: { raw: "<p>Hello <strong>world</strong></p>", rendered: "<p>Hello <strong>world</strong></p>" } },
    11: { id: 11, slug: "draft-post", status: "draft", link: "https://example.test/?p=11", modified_gmt: "2026-12-02T10:00:00", title: { raw: "Draft Post", rendered: "Draft Post" }, excerpt: { raw: "Short", rendered: "<p>Short</p>" }, content: { raw: "<p>Draft body</p>", rendered: "<p>Draft body</p>" } },
  },
  pages: {
    20: { id: 20, slug: "about", status: "publish", link: "https://example.test/about/", modified_gmt: "2026-12-03T10:00:00", title: { raw: "About", rendered: "About" }, excerpt: { raw: "", rendered: "" }, content: { raw: "<p>About us</p>", rendered: "<p>About us</p>" } },
  },
};
let nextId = 100;

const mock = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const url = new URL(req.url, "http://x");
  const json = (status, body, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  if (req.headers.authorization !== GOOD_AUTH) return json(401, { code: "incorrect_password", message: "bad auth" });
  const body = raw ? JSON.parse(raw) : undefined;
  calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
  const p = url.pathname;
  if (p === "/wp-json/" || p === "/wp-json") return json(200, { name: "Mock Site", description: "A mock site", url: "https://example.test", home: "https://example.test", namespaces: ["wp/v2", "oembed/1.0"] });
  const m = p.match(/^\/wp-json\/wp\/v2\/(posts|pages)(?:\/(\d+))?$/);
  if (m) {
    const coll = items[m[1]];
    if (!m[2]) {
      if (req.method === "GET") {
        const status = url.searchParams.get("status") ?? "publish";
        const list = Object.values(coll).filter((i) => status === "any" || i.status === status);
        return json(200, list, { "X-WP-Total": String(list.length), "X-WP-TotalPages": "1" });
      }
      if (req.method === "POST") {
        const it = { id: nextId++, slug: body.slug ?? "new-draft", status: body.status, link: "https://example.test/?p=new", modified_gmt: "2026-12-21T10:00:00", title: { raw: body.title ?? "" }, excerpt: { raw: body.excerpt ?? "" }, content: { raw: body.content ?? "" } };
        coll[it.id] = it;
        return json(201, it);
      }
    } else {
      const it = coll[m[2]];
      if (!it) return json(404, { code: "rest_post_invalid_id", message: "Invalid ID" });
      if (req.method === "GET") return json(200, it);
      if (req.method === "POST" || req.method === "PUT") {
        Object.assign(it, body.title !== undefined ? { title: { raw: body.title } } : {}, body.content !== undefined ? { content: { raw: body.content } } : {}, body.status !== undefined ? { status: body.status } : {});
        return json(200, it);
      }
    }
  }
  if (p === "/wp-json/wp/v2/categories") return json(200, [{ id: 1, name: "News", slug: "news", count: 3, taxonomy: "category" }], { "X-WP-Total": "1" });
  if (p === "/wp-json/wp/v2/tags") return json(200, [{ id: 5, name: "Tips &amp; Tricks", slug: "tips", count: 2, taxonomy: "post_tag" }], { "X-WP-Total": "1" });
  return json(404, { code: "rest_no_route", message: "no route" });
});

let mockBase;
before(async () => {
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  mockBase = "http://127.0.0.1:" + mock.address().port;
});
after(() => mock.close());

// ---------- stdio client ----------
function startServer(env = {}) {
  const baseEnv = { ...process.env };
  for (const k of ["WP_SITE_URL", "WP_USERNAME", "WP_APP_PASSWORD", "WP_ALLOW_INSECURE_LOCALHOST"]) delete baseEnv[k];
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...baseEnv, WP_SITE_URL: mockBase, WP_USERNAME: USER, WP_APP_PASSWORD: PASS_SPACED, WP_ALLOW_INSECURE_LOCALHOST: "true", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const pending = new Map();
  let nextRpcId = 1;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const id = nextRpcId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  const call = async (name, args = {}) => {
    const msg = await rpc("tools/call", { name, arguments: args });
    const text = msg.result.content[0].text;
    return { isError: msg.result.isError === true, text, data: JSON.parse(text) };
  };
  const stop = () => { child.stdin.end(); child.kill(); };
  return { rpc, notify, call, stop, stderr: () => stderr, alive: () => child.exitCode === null };
}

async function withServer(env, fn) {
  const s = startServer(env);
  try {
    const init = await s.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    s.notify("notifications/initialized");
    return await fn(s, init);
  } finally {
    s.stop();
  }
}

const writes = () => calls.filter((c) => c.method !== "GET");

// ---------- Tests ----------

test("initialize and tools/list expose wp-draft-audit 0.1.0 and all 6 tools with inputSchemas", async () => {
  await withServer({}, async (s, init) => {
    assert.equal(init.result.serverInfo.name, "wp-draft-audit");
    assert.equal(init.result.serverInfo.version, "0.1.0");
    const list = await s.rpc("tools/list", {});
    const tools = list.result.tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), [...EXPECTED_TOOLS].sort());
    for (const t of tools) {
      assert.equal(t.inputSchema.type, "object", t.name);
      assert.equal(typeof t.description, "string");
    }
  });
});

test("read tools return domain shapes from mock WordPress REST v2", async () => {
  await withServer({}, async (s) => {
    const audit = await s.call("wp_site_audit");
    assert.equal(audit.isError, false, audit.text);
    assert.deepEqual(audit.data, {
      siteUrl: "https://example.test", siteName: "Mock Site", description: "A mock site", restApiOk: true,
      wpNamespaces: ["wp/v2", "oembed/1.0"], draftPostCount: 1, publishedPostCount: 1, draftPageCount: 0, publishedPageCount: 1,
    });
    assert.ok(!calls.some((c) => c.path.includes("/plugins")), "never calls /wp/v2/plugins");

    const list = await s.call("wp_list_content", { type: "post", status: "draft" });
    assert.equal(list.isError, false, list.text);
    assert.equal(list.data.items.length, 1);
    assert.deepEqual(list.data.items[0], { id: 11, type: "post", slug: "draft-post", title: "Draft Post", status: "draft", link: "https://example.test/?p=11", modifiedGmt: "2026-12-02T10:00:00", excerpt: "Short" });
    const lastList = calls.filter((c) => c.method === "GET" && c.path === "/wp-json/wp/v2/posts").at(-1);
    assert.equal(lastList.query.status, "draft");
    assert.equal(lastList.query.per_page, "20");

    const pages = await s.call("wp_list_content", { type: "page" });
    assert.equal(pages.data.items[0].type, "page");

    const one = await s.call("wp_get_content", { type: "post", id: 10 });
    assert.equal(one.isError, false, one.text);
    assert.equal(one.data.contentText, "Hello world");
    assert.equal(one.data.excerpt, "Welcome & enjoy");
    assert.equal("contentHtml" in one.data, false);
    const raw = await s.call("wp_get_content", { type: "post", id: 10, includeRawHtml: true });
    assert.equal(raw.data.contentHtml, "<p>Hello <strong>world</strong></p>");

    const cats = await s.call("wp_list_taxonomies", { taxonomy: "categories" });
    assert.deepEqual(cats.data.items[0], { id: 1, taxonomy: "categories", name: "News", slug: "news", count: 3 });
    const tags = await s.call("wp_list_taxonomies", { taxonomy: "tags" });
    assert.deepEqual(tags.data.items[0], { id: 5, taxonomy: "tags", name: "Tips & Tricks", slug: "tips", count: 2 });
  });
});

test("wp_create_draft always sends status draft upstream", async () => {
  await withServer({}, async (s) => {
    const before = writes().length;
    const r = await s.call("wp_create_draft", { type: "post", title: "New Draft", content: "<p>Body</p>", status: "publish", categories: [1] });
    // additionalProperties is false in the schema, but the server must still force draft even if a client sends status.
    const w = writes().slice(before);
    assert.equal(w.length, 1);
    assert.equal(w[0].method, "POST");
    assert.equal(w[0].path, "/wp-json/wp/v2/posts");
    assert.equal(w[0].body.status, "draft");
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.item.status, "draft");
  });
});

test("wp_update_draft updates an existing draft and refuses a published post without writing", async () => {
  await withServer({}, async (s) => {
    let before = writes().length;
    const ok = await s.call("wp_update_draft", { type: "post", id: 11, title: "Draft Post Edited", status: "publish" });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(ok.data.item.status, "draft");
    assert.equal(ok.data.item.title, "Draft Post Edited");
    let w = writes().slice(before);
    assert.equal(w.length, 1);
    assert.equal(w[0].body.status, "draft");

    before = writes().length;
    const blocked = await s.call("wp_update_draft", { type: "post", id: 10, title: "Hijack" });
    assert.equal(blocked.isError, true);
    assert.equal(blocked.data.error, "non_draft_blocked");
    assert.equal(blocked.data.details.status, "publish");
    assert.equal(writes().length, before, "no POST/PUT sent upstream");
    assert.equal(items.posts[10].title.raw, "Hello World");
    assert.equal(items.posts[10].status, "publish");
  });
});

test("HTTPS enforcement refuses http://example.com without opt-in", async () => {
  await withServer({ WP_SITE_URL: "http://example.com" }, async (s) => {
    const r = await s.call("wp_site_audit");
    assert.equal(r.isError, true);
    assert.equal(r.data.error, "insecure_site_url");
  });
  await withServer({ WP_ALLOW_INSECURE_LOCALHOST: "false" }, async (s) => {
    const r = await s.call("wp_site_audit");
    assert.equal(r.data.error, "insecure_site_url");
  });
});

test("missing credentials and unresolved placeholder return missing_credentials, no secret leak, server stays alive", async () => {
  for (const env of [{ WP_APP_PASSWORD: "" }, { WP_APP_PASSWORD: "$" + "{WP_APP_PASSWORD}" }, { WP_SITE_URL: "$" + "{WP_SITE_URL}" }]) {
    await withServer(env, async (s) => {
      const r = await s.call("wp_site_audit");
      assert.equal(r.isError, true);
      assert.equal(r.data.error, "missing_credentials");
      assert.ok(!r.text.includes(PASS) && !r.text.includes(PASS_SPACED));
      const ping = await s.rpc("ping", {});
      assert.deepEqual(ping.result, {});
      assert.ok(s.alive());
      assert.equal(s.stderr(), "");
    });
  }
});

test("Basic Auth strips spaces in Application Password and errors never leak it", async () => {
  await withServer({}, async (s) => {
    const r = await s.call("wp_get_content", { id: 10 });
    assert.equal(r.isError, false, r.text); // mock only accepts the space-stripped password
  });
  await withServer({ WP_APP_PASSWORD: "wrong PASS word 9999" }, async (s) => {
    const r = await s.call("wp_site_audit");
    assert.equal(r.isError, true);
    assert.equal(r.data.error, "unauthorized");
    assert.match(r.text, /Authorization/);
    for (const secret of ["wrong PASS word 9999", "wrongPASSword9999", Buffer.from(USER + ":wrongPASSword9999").toString("base64")]) assert.ok(!r.text.includes(secret));
  });
});
