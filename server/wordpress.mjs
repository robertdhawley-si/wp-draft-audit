// WordPress REST API v2 client for wp-draft-audit. Zero dependencies.
// Credentials come strictly from environment variables. No file fallbacks.

export class WpError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    if (details) this.details = details;
  }
}

const REQUIRED = ["WP_SITE_URL", "WP_USERNAME", "WP_APP_PASSWORD"];
const PLACEHOLDER = /^\$\{[^}]*\}$/;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function envValue(name) {
  const v = process.env[name];
  if (typeof v !== "string") return "";
  const t = v.trim();
  return PLACEHOLDER.test(t) ? "" : t;
}

// Returns { baseUrl, authHeader } or throws WpError("missing_credentials" | "insecure_site_url" | "invalid_site_url").
export function getConfig() {
  const missing = REQUIRED.filter((n) => !envValue(n));
  if (missing.length) {
    throw new WpError(
      "missing_credentials",
      "Missing or unresolved environment variable(s): " + missing.join(", ") +
        ". Set WP_SITE_URL, WP_USERNAME, and WP_APP_PASSWORD in the plugin environment.",
    );
  }
  const rawUrl = envValue("WP_SITE_URL").replace(/\/+$/, "").replace(/\/wp-json$/, "");
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WpError("invalid_site_url", "WP_SITE_URL is not a valid URL. Use a full URL such as https://example.com.");
  }
  if (url.protocol === "http:") {
    const localOk = LOCAL_HOSTS.has(url.hostname) && process.env.WP_ALLOW_INSECURE_LOCALHOST === "true";
    if (!localOk) {
      throw new WpError(
        "insecure_site_url",
        "WP_SITE_URL must use https://. Plain http:// is refused so the Application Password is never sent unencrypted " +
          "(http://127.0.0.1 or http://localhost is allowed only for local mock testing with WP_ALLOW_INSECURE_LOCALHOST=true).",
      );
    }
  } else if (url.protocol !== "https:") {
    throw new WpError("invalid_site_url", "WP_SITE_URL must use https://.");
  }
  const user = envValue("WP_USERNAME");
  const pass = envValue("WP_APP_PASSWORD").replace(/\s+/g, "");
  const authHeader = "Basic " + Buffer.from(user + ":" + pass, "utf8").toString("base64");
  return { baseUrl: rawUrl, authHeader, secrets: [pass, envValue("WP_APP_PASSWORD")] };
}

function redact(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join("[redacted]");
  return out;
}

function statusError(status, route, wpCode) {
  const where = " (" + route + ")";
  if (status === 401) {
    return new WpError("unauthorized", "WordPress rejected the credentials (HTTP 401)" + where +
      ". Check WP_USERNAME and WP_APP_PASSWORD. Some hosts or security plugins strip the Authorization header; " +
      "if the password is correct, ask the host to pass Authorization through to PHP.");
  }
  if (status === 403) {
    return new WpError("forbidden", "WordPress refused access (HTTP 403)" + where +
      ". The account may lack the Editor role capability for this content, or a host firewall or security plugin " +
      "may be blocking REST API or Application Password requests.");
  }
  if (status === 404) {
    return new WpError("not_found", "WordPress REST route not found (HTTP 404)" + where +
      ". Check the item ID and WP_SITE_URL. A site-wide 404 can mean the REST API is disabled by a plugin, " +
      "or pretty permalinks are off (enable a permalink structure other than Plain).");
  }
  return new WpError("wordpress_error", "WordPress returned HTTP " + status + where + (wpCode ? " [" + wpCode + "]" : "") + ".");
}

// Low-level request. Returns { status, headers, json }.
export async function request(method, route, { query, body } = {}) {
  const cfg = getConfig();
  const u = new URL(cfg.baseUrl + "/wp-json" + route);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  const headers = { Authorization: cfg.authHeader, Accept: "application/json", "User-Agent": "wp-draft-audit/0.1.0" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(u, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new WpError("network_error", redact("Could not reach the WordPress site: " + (err?.cause?.code ?? err?.name ?? "request failed") + ".", cfg.secrets));
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) throw statusError(res.status, route, typeof json?.code === "string" ? json.code : null);
  if (json === null) {
    throw new WpError("invalid_response", "WordPress returned a non-JSON response for " + route + ". Check WP_SITE_URL and that the REST API is enabled.");
  }
  return { status: res.status, headers: res.headers, json };
}

// ---------- Shape mappers ----------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "...", mdash: "\u2014", ndash: "\u2013", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"' };

export function htmlToText(html) {
  return String(html ?? "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|blockquote|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

const field = (v) => (v && typeof v === "object" ? ((typeof v.raw === "string" && v.raw !== "" ? v.raw : (v.rendered ?? ""))) : (v ?? ""));

export function toContent(item, type, { single = false, includeRawHtml = false } = {}) {
  const out = {
    id: item?.id ?? null,
    type,
    slug: item?.slug ?? "",
    title: htmlToText(field(item?.title)),
    status: item?.status ?? null,
    link: item?.link ?? null,
    modifiedGmt: item?.modified_gmt ?? null,
    excerpt: htmlToText(field(item?.excerpt)),
  };
  if (single) {
    out.contentText = htmlToText(field(item?.content));
    if (includeRawHtml) out.contentHtml = String(field(item?.content));
  }
  return out;
}

export function toTerm(t, taxonomy) {
  return { id: t?.id ?? null, taxonomy, name: htmlToText(t?.name), slug: t?.slug ?? "", count: t?.count ?? 0 };
}
