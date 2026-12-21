#!/usr/bin/env node
// wp-draft-audit MCP server: hand-rolled JSON-RPC 2.0 over stdio (newline-delimited JSON). Zero dependencies.
// Read-only and draft-only: no publish, delete, user, plugin, theme, or settings endpoints exist here.
import { createInterface } from "node:readline";
import * as wp from "./wordpress.mjs";

const SERVER_INFO = { name: "wp-draft-audit", version: "0.1.0" };
const PROTOCOL_VERSION = "2025-06-18";

// ---------- Tool definitions ----------

const typeArg = { type: "string", enum: ["post", "page"], description: "Content type: post or page." };
const idArg = { type: "integer", minimum: 1, description: "WordPress post or page ID." };
const idList = (what) => ({ type: "array", items: { type: "integer", minimum: 1 }, description: what + " IDs (posts only)." });

const draftFields = {
  excerpt: { type: "string", description: "Optional excerpt." },
  slug: { type: "string", description: "Optional URL slug." },
  categories: idList("Category"),
  tags: idList("Tag"),
};

const TOOLS = [
  {
    name: "wp_site_audit",
    description: "Read-only site audit (WpSiteAudit): site name, description, REST API reachability, namespaces, and published/draft counts for posts and pages.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "wp_list_content",
    description: "List posts or pages as WpContent summaries, filtered by status and optional search.",
    inputSchema: {
      type: "object",
      properties: {
        type: { ...typeArg, default: "post" },
        status: { type: "string", enum: ["publish", "draft", "pending", "future", "any"], default: "publish" },
        search: { type: "string", description: "Optional search term." },
        page: { type: "integer", minimum: 1, default: 1 },
        perPage: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wp_get_content",
    description: "Fetch one post or page by ID as WpContent with contentText (and contentHtml when includeRawHtml is true).",
    inputSchema: {
      type: "object",
      properties: { type: { ...typeArg, default: "post" }, id: idArg, includeRawHtml: { type: "boolean", default: false } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "wp_list_taxonomies",
    description: "List categories or tags as WpTaxonomyTerm.",
    inputSchema: {
      type: "object",
      properties: {
        taxonomy: { type: "string", enum: ["categories", "tags"], default: "categories" },
        search: { type: "string" },
        perPage: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wp_create_draft",
    description: "Create a new post or page as a draft. Always saved with status draft; never publishes.",
    inputSchema: {
      type: "object",
      properties: { type: { ...typeArg, default: "post" }, title: { type: "string" }, content: { type: "string" }, ...draftFields },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "wp_update_draft",
    description: "Update an existing draft post or page. Refuses with non_draft_blocked if the item is not currently a draft. Never publishes.",
    inputSchema: {
      type: "object",
      properties: { type: { ...typeArg, default: "post" }, id: idArg, title: { type: "string" }, content: { type: "string" }, ...draftFields },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

// ---------- Helpers ----------

class ToolError extends Error {}

function clampInt(v, def, min, max, name) {
  if (v === undefined || v === null) return def;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new ToolError(name + " must be an integer");
  return Math.min(Math.max(n, min), max);
}

function contentType(a) {
  const t = a.type ?? "post";
  if (t !== "post" && t !== "page") throw new ToolError('type must be "post" or "page"');
  return t;
}
const routeFor = (type) => (type === "page" ? "/wp/v2/pages" : "/wp/v2/posts");

function itemId(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ToolError("id must be a positive integer");
  return n;
}

function intIds(v, name) {
  if (!Array.isArray(v)) throw new ToolError(name + " must be an array of integer IDs");
  return v.map((x) => {
    const n = Number(x);
    if (!Number.isInteger(n) || n < 1) throw new ToolError(name + " must contain positive integer IDs");
    return n;
  });
}

// Builds a draft-only body. status is always forced to "draft" last, so callers cannot publish.
function draftBody(a, type, { creating }) {
  const body = {};
  if (creating || a.title !== undefined) {
    if (typeof a.title !== "string" || !a.title.trim()) throw new ToolError("title must be a non-empty string");
    body.title = a.title;
  }
  for (const k of ["content", "excerpt", "slug"]) if (a[k] !== undefined) body[k] = String(a[k]);
  if (type === "post") {
    if (a.categories !== undefined) body.categories = intIds(a.categories, "categories");
    if (a.tags !== undefined) body.tags = intIds(a.tags, "tags");
  } else if (a.categories !== undefined || a.tags !== undefined) {
    throw new ToolError("categories and tags apply to posts only");
  }
  if (!creating && Object.keys(body).length === 0) throw new ToolError("Provide at least one field to update");
  body.status = "draft";
  return body;
}

async function countTotal(route, status) {
  try {
    const r = await wp.request("GET", route, { query: { status, per_page: 1, context: "edit", _fields: "id" } });
    const n = Number(r.headers.get("x-wp-total"));
    return Number.isFinite(n) ? n : (Array.isArray(r.json) ? r.json.length : null);
  } catch (err) {
    if (err?.code === "not_found" && status !== "publish") return 0;
    throw err;
  }
}

// ---------- Handlers ----------

const HANDLERS = {
  async wp_site_audit() {
    const root = await wp.request("GET", "/");
    const [publishedPostCount, draftPostCount, publishedPageCount, draftPageCount] = await Promise.all([
      countTotal("/wp/v2/posts", "publish"),
      countTotal("/wp/v2/posts", "draft"),
      countTotal("/wp/v2/pages", "publish"),
      countTotal("/wp/v2/pages", "draft"),
    ]);
    const j = root.json ?? {};
    return {
      siteUrl: j.url ?? j.home ?? null,
      siteName: wp.htmlToText(j.name),
      description: wp.htmlToText(j.description),
      restApiOk: true,
      wpNamespaces: Array.isArray(j.namespaces) ? j.namespaces : [],
      draftPostCount, publishedPostCount, draftPageCount, publishedPageCount,
    };
  },

  async wp_list_content(a) {
    const type = contentType(a);
    const status = a.status ?? "publish";
    if (!["publish", "draft", "pending", "future", "any"].includes(status)) throw new ToolError("invalid status");
    const page = clampInt(a.page, 1, 1, 1e6, "page");
    const perPage = clampInt(a.perPage, 20, 1, 50, "perPage");
    const query = { status, page, per_page: perPage, context: "edit" };
    if (a.search) query.search = String(a.search);
    let r;
    try {
      r = await wp.request("GET", routeFor(type), { query });
    } catch (err) {
      if (err?.code === "wordpress_error" && /HTTP 400/.test(err.message) && page > 1) return { type, status, page, perPage, total: 0, totalPages: 0, items: [] };
      throw err;
    }
    const items = (Array.isArray(r.json) ? r.json : []).map((i) => wp.toContent(i, type));
    return {
      type, status, page, perPage,
      total: Number(r.headers.get("x-wp-total") ?? items.length),
      totalPages: Number(r.headers.get("x-wp-totalpages") ?? 1),
      items,
    };
  },

  async wp_get_content(a) {
    const type = contentType(a);
    const id = itemId(a.id);
    const r = await wp.request("GET", routeFor(type) + "/" + id, { query: { context: "edit" } });
    return wp.toContent(r.json, type, { single: true, includeRawHtml: a.includeRawHtml === true });
  },

  async wp_list_taxonomies(a) {
    const taxonomy = a.taxonomy ?? "categories";
    if (taxonomy !== "categories" && taxonomy !== "tags") throw new ToolError('taxonomy must be "categories" or "tags"');
    const perPage = clampInt(a.perPage, 50, 1, 100, "perPage");
    const query = { per_page: perPage };
    if (a.search) query.search = String(a.search);
    const r = await wp.request("GET", "/wp/v2/" + taxonomy, { query });
    const items = (Array.isArray(r.json) ? r.json : []).map((t) => wp.toTerm(t, taxonomy));
    return { taxonomy, total: Number(r.headers.get("x-wp-total") ?? items.length), items };
  },

  async wp_create_draft(a) {
    const type = contentType(a);
    const body = draftBody(a, type, { creating: true });
    const r = await wp.request("POST", routeFor(type), { body });
    if (r.json?.status !== "draft") {
      throw new wp.WpError("unexpected_status", "WordPress saved the item with status " + JSON.stringify(r.json?.status ?? null) + " instead of draft. Review it in wp-admin.");
    }
    return { created: true, item: wp.toContent(r.json, type, { single: true }) };
  },

  async wp_update_draft(a) {
    const type = contentType(a);
    const id = itemId(a.id);
    const body = draftBody(a, type, { creating: false });
    const current = await wp.request("GET", routeFor(type) + "/" + id, { query: { context: "edit", _fields: "id,status" } });
    const status = current.json?.status ?? null;
    if (status !== "draft") {
      throw new wp.WpError(
        "non_draft_blocked",
        "Refused: " + type + " " + id + " has status " + JSON.stringify(status) + ". wp_update_draft only edits items that are currently drafts.",
        { id, type, status },
      );
    }
    const r = await wp.request("POST", routeFor(type) + "/" + id, { body });
    if (r.json?.status !== "draft") {
      throw new wp.WpError("unexpected_status", "WordPress saved the item with status " + JSON.stringify(r.json?.status ?? null) + " instead of draft. Review it in wp-admin.");
    }
    return { updated: true, item: wp.toContent(r.json, type, { single: true }) };
  },
};

async function callTool(name, args) {
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : null;
  if (!handler) return { content: [{ type: "text", text: "Unknown tool: " + name }], isError: true };
  try {
    const result = await handler(args && typeof args === "object" ? args : {});
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result };
  } catch (err) {
    const payload = { error: err?.code ?? (err instanceof ToolError ? "invalid_request" : "error"), message: String(err?.message ?? err) };
    if (err?.details) payload.details = err.details;
    return { content: [{ type: "text", text: JSON.stringify(payload) }], isError: true };
  }
}

// ---------- JSON-RPC over stdio ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const reply = (result) => { if (!isNotification) send({ jsonrpc: "2.0", id: msg.id, result }); };
  switch (msg.method) {
    case "initialize":
      reply({
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
      return;
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      reply({});
      return;
    case "tools/list":
      reply({ tools: TOOLS });
      return;
    case "tools/call":
      reply(await callTool(msg.params?.name, msg.params?.arguments));
      return;
    default:
      if (!isNotification) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  Promise.resolve(handle(msg)).catch((err) => {
    if (msg && msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err?.message ?? err) } });
  });
});
