# Cloudflare Cache Rule for the public API

Cloudflare does not cache JSON or extensionless paths by default, even when the
origin answers `Cache-Control: public`. Apply this rule at deploy time, only
when Duardo orders it, on the `duardo.dev` zone (Free plan: 10 cache rules;
the `matches` operator is not available, so the expression only uses `in`,
`eq` and `wildcard`).

The origin decides everything else: which routes are public, for how long
(`max-age`, `s-maxage`, `stale-while-revalidate`), and that errors, incomplete
answers (an anime or a home still missing data), private routes and the live
channel are `no-store`. The rule only makes the public GET
routes eligible and tells Cloudflare to respect the origin, so a path that
matches by mistake still answers `no-store` and is never kept.

## Rule

- **Name**: `animehub-api public GET`
- **When incoming requests match** (expression editor):

```txt
(http.host eq "animehub-api.duardo.dev"
 and http.request.method in {"GET" "HEAD"}
 and not any(lower(http.request.headers.names[*])[*] eq "authorization")
 and (
   http.request.uri.path in {"/api/v1/home" "/api/v1/schedule" "/api/v1/catalog" "/api/v1/catalog/suggestions" "/api/v1/desktop/releases/latest" "/api/v1/sitemap/anime"}
   or (http.request.uri.path wildcard "/api/v1/anime/*" and not http.request.uri.path wildcard "/api/v1/anime/*/*")
   or http.request.uri.path wildcard "/api/v1/anime/*/episodes"
 ))
```

- **Then**:
  - **Cache eligibility**: Eligible for cache
  - **Edge TTL**: Use cache-control header if present, bypass cache if not
    (`bypass_by_default`)
  - **Browser TTL**: Respect origin TTL
  - **Cache key**: keep the default (the whole query string is part of the
    key: catalog filters, `page`, `order`, `search`, `q`, `channel`,
    `manifests`, `incomingRelations` and `since` select different answers, and
    `asOf` a copy made after a change); turning on
    **Sort query string** is safe.
  - **Serve stale content while revalidating**: on (default), so
    `stale-while-revalidate` applies.
  - **Respect strong ETags**: off (default). The origin only sends weak ETags.
  - Leave **Status code TTL** empty: a TTL there would override the origin and
    cache 404/503 answers.

Equivalent API body for the zone's `http_request_cache_settings` entrypoint
ruleset (add it to the existing rules; a `PUT` replaces them all):

```json
{
  "description": "animehub-api public GET",
  "expression": "(http.host eq \"animehub-api.duardo.dev\" and http.request.method in {\"GET\" \"HEAD\"} and not any(lower(http.request.headers.names[*])[*] eq \"authorization\") and (http.request.uri.path in {\"/api/v1/home\" \"/api/v1/schedule\" \"/api/v1/catalog\" \"/api/v1/catalog/suggestions\" \"/api/v1/desktop/releases/latest\" \"/api/v1/sitemap/anime\"} or (http.request.uri.path wildcard \"/api/v1/anime/*\" and not http.request.uri.path wildcard \"/api/v1/anime/*/*\") or http.request.uri.path wildcard \"/api/v1/anime/*/episodes\"))",
  "action": "set_cache_settings",
  "action_parameters": {
    "cache": true,
    "edge_ttl": { "mode": "bypass_by_default" },
    "browser_ttl": { "mode": "respect_origin" },
    "cache_key": { "ignore_query_strings_order": true }
  }
}
```

## Why each condition

- **Host**: the web (`animehub.duardo.dev`) is not part of this rule.
- **GET/HEAD**: `POST /anime/:slug/downloads/resolve`, `POST .../download-jobs`
  and `POST /desktop/releases/sync` share path prefixes with public routes.
- **No `Authorization`**: capability-protected requests never reach the cache,
  whatever the path. `http.request.headers.names` keeps the original case, so
  it is lowercased first.
- **Paths**: the same list as `PUBLIC_ROUTES` in `src/common/http-cache.ts`.
  `/anime/*` without a second segment is the detail and `/anime/changes`;
  `/anime/*/episodes` is the episode list. `wildcard` matches `/` too and is
  case-insensitive; the origin routes are case-sensitive, so anything else that
  matches is a 404 with `no-store`. Keep this list in step when a public route
  is added.
- **`bypass_by_default`**: a response without `Cache-Control` is not kept.

## CORS and Vary

Public GET answers carry `Access-Control-Allow-Origin: *` and no
`Vary: Origin`, so one cached copy serves every site. They carry
`Vary: Accept-Encoding`, which Cloudflare handles itself. Nor do they carry
anything of the visitor who asked: `X-RateLimit-*` and `X-Request-Id` are only
sent with `no-store` answers. Private routes keep the configured origins with
`Vary: Origin` and `no-store`.

## Check after applying

```sh
curl -sI https://animehub-api.duardo.dev/api/v1/home | grep -iE 'cf-cache-status|cache-control|etag|age'
# twice: the second answer shows cf-cache-status: HIT (or REVALIDATED / UPDATING)
curl -sI -H 'Authorization: Bearer x' https://animehub-api.duardo.dev/api/v1/home | grep -i cf-cache-status
# DYNAMIC or BYPASS
curl -sI https://animehub-api.duardo.dev/api/v1/health/live | grep -iE 'cf-cache-status|cache-control'
# DYNAMIC, private, no-store
```

The rule does not purge on a new desktop release: a copy of
`/desktop/releases/latest` is fresh for 5 minutes (`s-maxage=300`) and may be
served for 5 more while it is renewed (`stale-while-revalidate=300`); the first
request after minute 5 renews the copy. The API itself answers from memory for
up to 1 minute after reading the database (`DESKTOP_RELEASE_CACHE_TTL_MS`). A
`paused` kill switch set in the database therefore reaches every client within
11 minutes, and so does a newly published release once the API has synced it
(at once through the webhook, within 15 minutes without it).
