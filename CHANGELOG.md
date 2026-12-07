# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - 2026-12-07

Major capability & resilience release: per-vendor circuit breaker, search filters, regional Bing & 3 new vendors (`duckduckgo`, `searxng`, `brave`), superset cache reuse, MCP tool annotations, and automated npm release workflow.

### Added

- **Per-vendor circuit breaker & cooldown.**
  - New environment variables `WEBSEARCH_COOLDOWN_MS` (default `60000`, range `0–3600000`, `0` disables) and `WEBSEARCH_FAILURE_THRESHOLD` (default `2`, range `1–20`).
  - Tracks per-vendor `{ failures, cooldownUntil, trips, lastError }` in `createSearchEngine()` and exposes vendor health snapshots via `engine.stats().vendors`.
  - Demotes actively cooled vendors behind healthy or expired-cooldown (half-open) vendors while preserving configured order; falls back to the original order if all vendors are cooled down.
  - Triggers immediate cooldown on HTTP 429 or rate-limit responses (`isRateLimitError()`), resets state and logs recovery on success, and never counts `CancelledError` toward failures or breaker trips.
- **MCP Tool `annotations` on `web_search`.**
  - Declares `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: true` on `TOOLS[0]`.
- **Optional `web_search` search filters (`includeDomains`, `excludeDomains`, `recency`).**
  - Strict JSON-RPC `-32602` validation via `parseSearchFilters()` (up to `MAX_FILTER_DOMAINS = 20` bare hostnames without scheme/path/whitespace; `recency` in `"day" | "week" | "month" | "year"`).
  - Mapped across all 6 vendors: Exa (`includeDomains`, `excludeDomains`, `startPublishedDate`), Tavily (`include_domains`, `exclude_domains`, `time_range`), Bing (`site:`/`-site:` + `filters=ex1:"ez1"|"ez2"|"ez3"`), DuckDuckGo (`site:`/`-site:` + `df=d|w|m|y`), SearXNG (`site:`/`-site:` + `time_range`), and Brave (`site:`/`-site:` + `freshness=pd|pw|pm|py`).
- **Regional Bing configuration & 3 new search vendors (`duckduckgo`, `searxng`, `brave`).**
  - `WEBSEARCH_BING_HOST` (default `"cn.bing.com"`, validated hostname) and `WEBSEARCH_LANG` (default `"zh-CN,zh;q=0.9,en;q=0.8"`, single-line `Accept-Language` header).
  - `duckduckgo` keyless HTML vendor (`decodeDdgUrl`, `parseDuckDuckGoResults`, treats HTTP 202 as rate-limited).
  - `searxng` self-hosted JSON vendor (`parseSearxngResults`, configured via `SEARXNG_URL` with strict `http://`/`https://` URL validation and trailing-slash stripping).
  - `brave` Search API vendor (`parseBraveResults`, configured via `BRAVE_API_KEY` sent exclusively in the `X-Subscription-Token` header).
  - All new vendors enforce the 5 MB streaming body cap (`readBody`), cancel non-2xx bodies (`cancelBody`), and sanitize HTML entities/snippets.
- **Superset cache reuse & filter-aware cache isolation.**
  - New `cacheBaseKey(query, filters)` stores `{ vendor, items, requestedCount }` under normalized query + sorted deduped filters while keeping `cacheKey(query, count, filters)` backward compatible.
  - Subsequent requests with a smaller or equal `numResults` (`items.length >= count || requestedCount >= count`) return `items.slice(0, count)` directly from cache with zero upstream calls; larger `numResults` miss and refresh. `createCache()` gains `get(key, accept)` and `peek(key)`.
- **Automated npm release workflow (`.github/workflows/release.yml`).**
  - Publishes to npm on `v*` tags (and `workflow_dispatch`) with `npm publish --provenance --access public`, tag-vs-`package.json` version check, syntax check, `npm test`, and offline smoke test.

### Changed

- `VENDOR_NAMES` expanded to `["exa", "tavily", "bing", "duckduckgo", "searxng", "brave"]` (`DEFAULT_VENDORS` remains `["exa", "tavily", "bing"]`).
- `package.json` bumped to `1.3.0` with added keywords (`duckduckgo`, `searxng`, `brave`, `circuit-breaker`).
- Expanded deterministic offline test suite from 66 to 75 tests (67 unit + 8 process-level) plus 10 offline smoke assertions.
- Updated `README.md` with `npx -y websearch-ring` usage, new environment variables, search filters, MCP annotations, circuit breaker, superset cache reuse, and release workflow documentation.

## [1.2.3] - 2026-12-07

Full codebase audit & hardening release.

### Fixed

- **Streaming body cap now actually runs on real `fetch()` `Response` objects.**
  `readBody()` previously checked `typeof res.text === "function"` before
  `res.body?.getReader?.()`, causing real HTTP responses to buffer the entire
  body in memory before checking the 5 MB limit. Streaming reads now take
  precedence, cancel the stream immediately on overflow, and normalize body-read
  timeouts/aborts into `timeout` / `CancelledError`. Non-2xx responses also
  cancel their body streams to avoid leaking undici sockets.
- **Exa API key is now sent in the `x-api-key` header only (never in the URL).**
  Removes `?exaApiKey=` from the request URL so credentials cannot land in
  upstream, proxy, or CDN access logs.
- **Exa MCP `isError: true` and SSE JSON-RPC errors now fail over properly.**
  Previously an upstream tool error with `isError: true` fell through to the
  prose fallback and was cached as a successful result for 20 minutes.
- **Bing HTML parsing fixed for real-world pages.** `decodeBingUrl()` now
  unescapes `&amp;` before matching `u=a1` redirect payloads and validates that
  decoded targets use `http(s)://`. `parseBingResults()` now extracts balanced
  `<li class="...b_algo...">` blocks, supporting multi-class items and nested
  sitelink `<ul><li>` lists without truncating `<p>` snippets.
- **Plain-text angle brackets are no longer stripped from Exa results.**
  `decodeEntities()` now separates HTML block tags with spaces, only strips
  valid HTML tags (preserving expressions like `if a < b and c > d`), and
  Exa results decode entities with `stripTags: false` so generics/JSX such as
  `std::vector<int>` and `<Suspense>` survive intact.
- **`isDirectInvocation()` now works via npm `bin` symlinks (`npx`) and
  Windows path casing differences.** Resolves `realpathSync` and compares
  case-insensitively on `win32`.
- **Concurrency, semaphore, and cancellation edge cases.**
  - `createSemaphore().acquire(signal)` removes aborted waiters from the queue
    immediately instead of leaving phantom entries queued.
  - `concurrency limit reached` no longer falsely logs for the `maxInflight`-th
    active request (`0 queued`) or for coalesced waiters.
  - `search()` short-circuits immediately when passed an already-aborted signal
    and guards collateral-damage retries with `entry.controller.signal.aborted`
    and a single-retry cap.
  - `buildRequestSignal()` uses native `AbortSignal.any()` when available
    (Node >= 20.3) and detaches listeners on Node 18 fallback.
  - `shutdown()` bounds `dispatcher.close()` with a 500 ms fallback to
    `dispatcher.destroy()`, avoiding multi-second stalls on aborted offline
    connections.
- **Cache eviction prefers sweeping expired entries before evicting live LRU
  entries**, and `cache.has()` now respects entry expiration.
- **Config header sanitization.** `EXA_API_KEY`, `TAVILY_API_KEY`, and
  `WEBSEARCH_UA` are now trimmed and validated against embedded CR/LF newlines;
  `-0` numeric values normalize to `0`.
- **MCP / JSON-RPC strictness and safe embedding.**
  - Rejects unknown `tools/call` arguments (`-32602`), matching the declared
    `additionalProperties: false` schema.
  - Returns `-32600 Invalid Request` when `method` is missing or not a string.
  - Suppresses replies for notification-form `initialize`, `server/discover`,
    `ping`, and `tools/list` messages.
  - Negotiates `protocolVersion` against `SUPPORTED_PROTOCOL_VERSIONS`.
  - Ignores `EPIPE` errors on closed stdout/stderr pipes.
  - `startServer()` returns `close()`, clears its sweep timer on close, and only
    exits the process when bound to stdio (safe for embedded custom streams).
- **Render & parser hardening.** Truncation avoids splitting UTF-16 surrogate
  pairs and also caps total-failure output at `maxChars`; `parseExaItems()`
  handles CRLF, `Published Date:`, `Text:`, and result count caps;
  `parseTavilyResults()` guards non-array `results` and `null` elements.

### Changed

- CI matrix now tests Ubuntu (Node 18, 20, 22) and Windows (Node 20).
- `package.json` `"files"` trims published tarball contents to runtime files
  (`index.js`, `README.md`, `CHANGELOG.md`, `LICENSE`).
- Expanded deterministic test suite from 53 to 66 tests.

## [1.2.0] - 2026-10-16

Security/robustness hardening pass from a full source review.

### Fixed

- **Exa API key no longer travels in the URL alone.** It is now sent in the
  `X-Exa-Api-Key` header *and* kept in the query string as a fallback, so the key
  does not land in upstream access logs when the endpoint understands the header.
- **Upstream response bodies are capped (DoS).** A new `readBody` helper enforces
  a 5 MB limit (checked via `Content-Length` and by streaming) for all three
  vendors, replacing unbounded `res.text()` / `res.json()` calls. An oversized
  body surfaces as a normal vendor failure and the ring rotates on.
- **Cancelling one coalesced waiter no longer fails the others.** When a shared
  request is aborted because every waiter left, waiters whose own signal did not
  fire are transparently retried instead of receiving the cancellation error.

### Added

- `WEBSEARCH_MAX_INFLIGHT` environment variable (default 16, range 1–256): bounds
  how many distinct queries hit the vendors at once. Excess queries **queue**
  (FIFO) instead of being rejected, and a `concurrency limit reached` hint is
  logged to stderr when the ring is saturated.
- `readBody`, `createSemaphore`, `MAX_BODY_BYTES` are exported for testing.
- Tests for the body cap, the Exa header, the semaphore/concurrency bound, and
  the coalesced-cancel retry path.

### Changed

- README documents the new variable, the body cap, and the corrected shutdown
  behaviour (stdin close waits for in-flight replies rather than aborting them).
- `numResults` non-integer truncation is now explicitly documented.

## [1.1.0] - 2026-10-15

Hardening release: no more silently swallowed configuration errors, no unbounded
cache growth, and a test suite that actually asserts.

### Fixed

- **Configuration values are validated strictly.** `WEBSEARCH_TIMEOUT_MS`,
  `WEBSEARCH_MAX_CHARS`, `WEBSEARCH_TTL_MS` and the new `WEBSEARCH_CACHE_MAX`
  must be integers within a documented range. Previously `WEBSEARCH_TIMEOUT_MS=12s`
  became `NaN`, `AbortSignal.timeout(NaN)` threw inside the per-vendor `catch`,
  and the user only ever saw `All search vendors failed`; `WEBSEARCH_MAX_CHARS`
  `NaN` silently disabled truncation; `WEBSEARCH_TTL_MS=""` silently turned the
  cache off. A bad value is now reported verbatim — with the variable name, the
  received value and the expected format — to both stderr and the `tools/call`
  response, and no vendor request is attempted while the configuration is broken.
- **The TTL cache is bounded (memory leak).** The cache was an unbounded `Map`
  whose expired entries were only removed when the very same key was requested
  again, so a long-lived server grew monotonically with the number of distinct
  queries. It is now a TTL + LRU cache with a configurable capacity
  (`WEBSEARCH_CACHE_MAX`, default 512) plus a periodic sweep on an `unref()`'d
  timer, and cache hits/evictions are logged to stderr.
- **Out-of-range HTML numeric entities no longer fail a vendor.** `&#999999999;`
  or `&#xD800;` used to make `String.fromCodePoint` throw, which was reported as
  the whole vendor failing. Invalid code points now keep their original text.
- **Exa responses are parsed in both shapes.** Only `data:` SSE frames were
  understood; a plain JSON body (which the `Accept` header also allows) was
  reported as an empty response and permanently demoted exa. Both are parsed now,
  and the error message distinguishes a changed upstream format from a genuinely
  empty answer (content-type + first bytes included).
- **Tool input validation.** `numResults` is truncated to an integer and clamped
  to 1–20 (`3.7` → `3`, `0` → `1`); non-numeric values return JSON-RPC `-32602`
  instead of being silently replaced by the default. `query` must be a non-empty
  string of at most 1000 characters.
- **`WEBSEARCH_VENDORS` misconfiguration is reported.** An empty list or unknown
  vendor names used to produce a dangling `Attempts:\n- `; the error now names
  the legal values (`exa, tavily, bing`).
- **`notifications/cancelled` is honoured.** A cancelled request now aborts the
  in-flight upstream fetch, cleans up the inflight bookkeeping, never writes its
  result into the cache, and is not answered. Replies for requests that were
  already received are still flushed when stdin closes (`… | node index.js`
  one-shot usage keeps working).
- **Clean shutdown on Windows.** `process.exit()` while libuv still had a closing
  socket/DNS handle aborted the process (`Assertion failed: !(handle->flags &
  UV_HANDLE_CLOSING)`, exit code `0xC0000409`). Shutdown now closes the fetch
  dispatcher and lets the event loop drain.
- **`serverInfo.version` no longer hardcodes `1.0.0`.** It is read from
  `package.json`, so it can not drift from the published version.

### Added

- `test/unit.test.mjs` and `test/server.test.mjs` (47 deterministic tests, no
  network): config parsing, entity decoding, exa/tavily/bing parsing, cache
  eviction/expiry, cache-hit and coalescing paths, cancellation, render output,
  JSON-RPC error codes, and real stdio process tests.
- `smoke-test.mjs` now asserts on every reply (response id, non-empty
  `content[0].text`, result format, `, cached` on an identical repeat call,
  correct error codes) and exits non-zero on any failed assertion. `--offline`
  runs the protocol/validation/cancellation checks without touching the network.
- CI runs the unit/process tests and the offline smoke test in the blocking job;
  the network smoke test moved to a separate, non-blocking job.
- `WEBSEARCH_CACHE_MAX` environment variable.
- Package metadata: `repository`, `homepage`, `bugs`, `author`, `exports`.
  Importing the module no longer starts the server (the stdio loop only starts on
  direct execution), and the testable helpers are exported.
- This changelog.

### Changed

- Render/truncation, cache and HTTP helpers accept explicit dependencies so they
  can be tested without the network.

## [1.0.0] - 2026-09-23

### Added

- Initial release: keyless-first `exa → tavily → bing` rotation with automatic
  failover, per-vendor timeout, TTL cache, identical-request coalescing,
  `via`/`attempts` transparency, single-file zero-dependency stdio MCP server.

[1.3.0]: https://github.com/TWFU-wcy/websearch-ring/releases/tag/v1.3.0
[1.2.3]: https://github.com/TWFU-wcy/websearch-ring/releases/tag/v1.2.3
[1.2.0]: https://github.com/TWFU-wcy/websearch-ring/releases/tag/v1.2.0
[1.1.0]: https://github.com/TWFU-wcy/websearch-ring/releases/tag/v1.1.0
[1.0.0]: https://github.com/TWFU-wcy/websearch-ring/releases/tag/v1.0.0
