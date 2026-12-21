# wp-draft-audit: read-only audit and draft-only workflow for WordPress

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A lean, zero-dependency Agent Plugin (MCP server plus skill) that lets an SI assistant audit a WordPress site and prepare posts and pages **as drafts only**, through the native WordPress REST API v2 and Application Passwords.

> **Independent third-party plugin.** "for WordPress" describes compatibility only. wp-draft-audit is made by RUD Capital LLC and is not affiliated with, endorsed by, or sponsored by the WordPress Foundation or Automattic. WordPress is a trademark of the WordPress Foundation.

## What it does

| Tool | Purpose | Returns |
| --- | --- | --- |
| `wp_site_audit` | Site name, description, REST API reachability, namespaces, published and draft counts for posts and pages | `WpSiteAudit` |
| `wp_list_content` | List posts or pages by status (`publish`, `draft`, `pending`, `future`, `any`) with optional search and paging | `WpContent[]` |
| `wp_get_content` | Read one post or page by ID, with `contentText` (and `contentHtml` on request) | `WpContent` |
| `wp_list_taxonomies` | List categories or tags | `WpTaxonomyTerm[]` |
| `wp_create_draft` | Create a post or page, always as a draft | `WpContent` |
| `wp_update_draft` | Edit an existing draft; refuses anything that is not currently a draft | `WpContent` |

### Data shapes

```
WpContent      = { id, type, slug, title, status, link, modifiedGmt, excerpt }
                 (+ contentText, and contentHtml when includeRawHtml is true, on wp_get_content)
WpSiteAudit    = { siteUrl, siteName, description, restApiOk, wpNamespaces,
                   draftPostCount, publishedPostCount, draftPageCount, publishedPageCount }
WpTaxonomyTerm = { id, taxonomy, name, slug, count }
```

## Safety model and hard exclusions

- **Draft only writes.** `wp_create_draft` always sends `status: "draft"`. `wp_update_draft` first reads the current item and refuses with `non_draft_blocked` (sending no write) unless its status is `draft`; the update body always carries `status: "draft"`.
- **No live publishing**, scheduling, or status changes.
- **No delete or trash** operations.
- **No user or role** reads or edits.
- **No plugin** install, activate, deactivate, or admin endpoints (the audit never calls `/wp/v2/plugins`).
- **No theme, PHP, or settings** edits.
- **Credentials from environment variables only.** Nothing is read from or written to disk.
- **HTTPS enforced.** `http://` site URLs are refused, except `127.0.0.1` or `localhost` when `WP_ALLOW_INSECURE_LOCALHOST=true` is set for local mock testing.
- Errors never echo the Application Password.

## Requirements

- Node.js 18 or newer (uses native `fetch`). No `npm install` needed.
- A WordPress site (5.6 or newer) with the REST API enabled and an Editor account that has an Application Password.

## Setup

1. In WordPress, sign in as a least-privilege **Editor** user. Go to **Users > Profile > Application Passwords**, name it (for example `wp-draft-audit`), and click **Add New Application Password**. Copy the generated password.
2. Set these environment variables for the plugin:
   - `WP_SITE_URL`: the site URL, for example `https://example.com`
   - `WP_USERNAME`: the Editor username
   - `WP_APP_PASSWORD`: the Application Password (spaces are stripped automatically)
3. Install or enable the plugin in your Agent Plugin client. The MCP server starts with `node server/index.mjs` from the plugin root.

Revoke the Application Password from the same profile screen at any time.

### Troubleshooting

- **`unauthorized` (HTTP 401):** check the username and Application Password. Some hosts or security plugins strip the `Authorization` header; ask the host to pass it through to PHP.
- **`forbidden` (HTTP 403):** the account may lack Editor capabilities, or a firewall or security plugin may block REST API requests.
- **`not_found` (HTTP 404):** check the item ID and `WP_SITE_URL`. A site-wide 404 can mean the REST API is disabled or pretty permalinks are off.
- **`missing_credentials`:** one of the three environment variables is missing or still an unresolved placeholder.

## Reviewer testing

### Offline smoke test (no WordPress site needed)

```bash
node --test test/smoke.test.mjs
```

The suite starts the MCP server over stdio against a local mock WordPress REST API v2 server on `127.0.0.1` and checks tool listing, all six tools, draft-only enforcement, the non-draft refusal, HTTPS enforcement, missing credentials, and Application Password handling.

### 3-step live test

1. Call `wp_site_audit` and confirm the site name and post/page counts match wp-admin.
2. Call `wp_create_draft` with `type: "post"` and a title such as "Reviewer draft". Confirm it appears under **Posts > Drafts** in wp-admin and is not published.
3. Call `wp_update_draft` on that draft ID and confirm the change. Then call `wp_update_draft` on any published post ID and confirm it is refused with `non_draft_blocked` and the published post is unchanged.

## Support

Email: r-d-hawley-hnm8xg+support@mail.grokbot.com

## License

MIT License. Copyright (c) 2026 RUD Capital LLC. See [LICENSE](LICENSE).
