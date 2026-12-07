// Deterministic unit tests — no network, no subprocesses.
// Run: node --test test/unit.test.mjs   (or: npm test)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_BING_HOST,
  DEFAULT_LANG,
  DEFAULT_PROTOCOL_VERSION,
  DEFAULT_VENDORS,
  INVALID_REQUEST,
  MAX_FILTER_DOMAINS,
  NUMERIC_SPECS,
  SUPPORTED_PROTOCOL_VERSIONS,
  VALID_RECENCY,
  VENDOR_NAMES,
  VERSION,
  MAX_BODY_BYTES,
  applyDomainFiltersToQuery,
  createSemaphore,
  readBody,
  buildRequestSignal,
  cacheBaseKey,
  cacheKey,
  CancelledError,
  clampSnippet,
  codePointToString,
  createCache,
  createMcpHandler,
  createSearchEngine,
  decodeBingUrl,
  decodeDdgUrl,
  decodeEntities,
  describeValue,
  extractExaText,
  exa,
  bing,
  brave,
  duckduckgo,
  searxng,
  tavily,
  formatConfigError,
  http,
  INVALID_PARAMS,
  isCancelled,
  isRateLimitError,
  isValidDomain,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  parseBingResults,
  parseBraveResults,
  parseConfig,
  parseDuckDuckGoResults,
  parseExaItems,
  parseNumResults,
  parseSearchFilters,
  parseSearxngResults,
  parseTavilyResults,
  readPackageVersion,
  renderResult,
  startServer,
  isDirectInvocation,
  invokedDirectly,
  TIMEOUT_ERROR,
} from "../index.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// ------------------------------------------------------------------ helpers

const makeRes = ({ status = 200, body = "", contentType = "application/json", payload } = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? contentType : null) },
    text: async () => text,
    json: async () => (payload !== undefined ? payload : JSON.parse(text)),
    body: null,
  };
};

const sse = (obj) => `event: message\ndata: ${JSON.stringify(obj)}\n\n`;
const contentFrame = (text, format = "sse") => {
  const msg = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } };
  return format === "sse" ? sse(msg) : JSON.stringify(msg);
};

const EXA_TEXT = [
  "Title: Node.js",
  "URL: https://nodejs.org/en",
  "Published: 2024-01-01",
  "",
  "Node.js is a JavaScript runtime built on Chrome's V8 engine.",
  "",
  "---",
  "",
  "Title: N/A",
  "URL: https://example.com/post?a=1&b=2",
  "",
  "# Example title line",
  "Some &amp; body text.",
].join("\n");

const collect = () => {
  const sent = [];
  return { sent, send: (m) => sent.push(m), log: () => {} };
};

const stubEngine = (impl) => ({ search: impl, stats: () => ({}) });

const baseConfig = (over = {}) => ({ ...parseConfig({}), ...over });

// ------------------------------------------------------------------ config

test("config: defaults when nothing is set", () => {
  const c = parseConfig({});
  assert.equal(c.ok, true);
  assert.deepEqual(c.errors, []);
  assert.deepEqual(VENDOR_NAMES, ["exa", "tavily", "bing", "duckduckgo", "searxng", "brave"]);
  assert.deepEqual(DEFAULT_VENDORS, ["exa", "tavily", "bing"]);
  assert.deepEqual(c.vendors, ["exa", "tavily", "bing"]);
  assert.equal(c.timeoutMs, 12000);
  assert.equal(c.maxChars, 12000);
  assert.equal(c.ttlMs, 1200000);
  assert.equal(c.cacheMax, 512);
  assert.equal(c.cooldownMs, 60000);
  assert.equal(c.failureThreshold, 2);
  assert.equal(c.bingHost, DEFAULT_BING_HOST);
  assert.equal(c.lang, DEFAULT_LANG);
  assert.equal(c.searxngUrl, null);
  assert.equal(c.exaApiKey, null);
  assert.equal(c.tavilyApiKey, null);
  assert.equal(c.braveApiKey, null);
  for (const name of Object.keys(NUMERIC_SPECS)) assert.equal(c.sources[name], "default", name);
});

test("config: every numeric variable rejects non-numbers, out-of-range and non-integers", () => {
  for (const [name, spec] of Object.entries(NUMERIC_SPECS)) {
    for (const bad of ["12s", "abc", "1.5", "0x10", "1e3", "Infinity", "NaN"]) {
      const c = parseConfig({ [name]: bad });
      assert.equal(c.ok, false, `${name}=${bad} should be rejected`);
      assert.equal(c.errors.length, 1);
      assert.match(c.errors[0], new RegExp(name));
      assert.match(c.errors[0], /not a valid number/);
      assert.equal(c.sources[name], "invalid");
    }
    const belowLow = spec.min - 1;
    if (belowLow >= Number.MIN_SAFE_INTEGER) {
      const c = parseConfig({ [name]: String(belowLow) });
      if (belowLow < 0 || spec.min - 1 !== spec.min) {
        assert.match(c.errors[0] ?? "", /out of range/, `${name}=${belowLow}`);
      }
    }
    const c = parseConfig({ [name]: String(spec.max + 1) });
    assert.equal(c.ok, false, `${name}=${spec.max + 1} should be rejected`);
    assert.match(c.errors[0], /out of range/);
    // invalid values fall back to the documented default: deterministic, not NaN
    const fieldOf = {
      WEBSEARCH_MAX_CHARS: "maxChars",
      WEBSEARCH_TTL_MS: "ttlMs",
      WEBSEARCH_TIMEOUT_MS: "timeoutMs",
      WEBSEARCH_CACHE_MAX: "cacheMax",
      WEBSEARCH_MAX_INFLIGHT: "maxInflight",
      WEBSEARCH_COOLDOWN_MS: "cooldownMs",
      WEBSEARCH_FAILURE_THRESHOLD: "failureThreshold",
    };
    assert.equal(c[fieldOf[name]], spec.def);
  }
});

test("config: S1 regression — WEBSEARCH_TIMEOUT_MS=12s yields a clear, caller-visible error", () => {
  const c = parseConfig({ WEBSEARCH_TIMEOUT_MS: "12s" });
  assert.equal(c.ok, false);
  assert.match(c.errors[0], /WEBSEARCH_TIMEOUT_MS="12s"/);
  assert.match(c.errors[0], /expected an integer between 1 and 600000/);
  assert.equal(Number.isFinite(c.timeoutMs), true);
  assert.equal(c.timeoutMs, 12000);
  const text = formatConfigError(c);
  assert.match(text, /misconfigured/);
  assert.match(text, /WEBSEARCH_TIMEOUT_MS="12s"/);
  assert.doesNotMatch(text, /All search vendors failed/);
});

test("config: empty string means 'unset' (default), 0 means 'disabled' for the TTL", () => {
  const empty = parseConfig({ WEBSEARCH_TTL_MS: "", WEBSEARCH_TIMEOUT_MS: "   " });
  assert.equal(empty.ok, true);
  assert.equal(empty.ttlMs, 1200000);
  assert.equal(empty.sources.WEBSEARCH_TTL_MS, "default");
  assert.equal(empty.timeoutMs, 12000);

  const zero = parseConfig({ WEBSEARCH_TTL_MS: "0" });
  assert.equal(zero.ok, true);
  assert.equal(zero.ttlMs, 0);
  assert.equal(zero.sources.WEBSEARCH_TTL_MS, "env");

  const small = parseConfig({ WEBSEARCH_CACHE_MAX: "   64  " });
  assert.equal(small.cacheMax, 64);
});

test("config: vendors are normalized, deduped and validated against the registry", () => {
  const norm = parseConfig({ WEBSEARCH_VENDORS: " EXA ,, tavily , EXA " });
  assert.equal(norm.ok, true);
  assert.deepEqual(norm.vendors, ["exa", "tavily"]);

  const single = parseConfig({ WEBSEARCH_VENDORS: "bing" });
  assert.deepEqual(single.vendors, ["bing"]);

  const blank = parseConfig({ WEBSEARCH_VENDORS: "   " });
  assert.equal(blank.ok, true);
  assert.deepEqual(blank.vendors, ["exa", "tavily", "bing"]);

  const nonsense = parseConfig({ WEBSEARCH_VENDORS: "nonsense" });
  assert.equal(nonsense.ok, false);
  assert.match(nonsense.errors[0], /"nonsense"/);
  assert.match(nonsense.errors[0], /exa, tavily, bing, duckduckgo, searxng, brave/);

  const partial = parseConfig({ WEBSEARCH_VENDORS: "exa,qwant" });
  assert.equal(partial.ok, false);
  assert.match(partial.errors[0], /"qwant"/);
  assert.deepEqual(partial.vendors, ["exa"]);

  const commas = parseConfig({ WEBSEARCH_VENDORS: ",,," });
  assert.equal(commas.ok, false);
  assert.match(commas.errors[0], /selects no vendor/);
});

test("config: multiple problems are reported together", () => {
  const c = parseConfig({ WEBSEARCH_TIMEOUT_MS: "12s", WEBSEARCH_CACHE_MAX: "-1", WEBSEARCH_VENDORS: "nope" });
  assert.equal(c.errors.length, 3);
  const text = formatConfigError(c);
  assert.equal(text.split("\n").length, 4);
});

test("version: package.json is the single source of truth", () => {
  assert.equal(VERSION, pkg.version);
  assert.equal(readPackageVersion(), pkg.version);
  assert.equal(readPackageVersion("file:///nonexistent/index.js"), "0.0.0");
});

// ------------------------------------------------------------------ entities (G5)

test("G5: bogus numeric entities never throw and are preserved verbatim", () => {
  const nasty = "&#999999999; &#xFFFFFFFF; &#xD800; &#55296; &#1114112; &#x110000;";
  let out;
  assert.doesNotThrow(() => {
    out = decodeEntities(nasty);
  });
  assert.equal(out, "&#999999999; &#xFFFFFFFF; &#xD800; &#55296; &#1114112; &#x110000;");
  assert.equal(codePointToString(0x11ffff), null);
  assert.equal(codePointToString(Number.NaN), null);
  assert.equal(codePointToString(-1), null);
  assert.equal(codePointToString(0xdfff), null);
  assert.equal(codePointToString(65), "A");
});

test("G5: valid entities and tags still decode", () => {
  assert.equal(decodeEntities("&lt;b&gt;hi&lt;/b&gt; &amp; &#65;&#x4e2d; &hellip;"), "<b>hi</b> & A中 …");
  assert.equal(decodeEntities("<p>a   b</p>"), "a b");
  assert.equal(decodeEntities("&unknown;"), "&unknown;");
  assert.equal(clampSnippet("&#999999999; " + "x".repeat(50), 10), "&#99999999…");
  assert.equal(clampSnippet("short", 10), "short");
});

test("G5/G6: a poisoned entity in a vendor payload cannot fail the vendor", () => {
  const items = parseTavilyResults({
    results: [{ title: "Boom &#999999999; &#xD800;", url: "https://x.test", content: "body &#xD800; ok", score: 0.98765 }],
  });
  assert.equal(items[0].title, "Boom &#999999999; &#xD800;");
  assert.equal(items[0].score, 0.988);

  const html = `<li class="b_algo"><h2><a href="https://y.test/a">Bad &#999999999;</a></h2><p>snip &#xD800; text</p></li>`;
  const bingItems = parseBingResults(html, 5);
  assert.equal(bingItems.length, 1);
  assert.equal(bingItems[0].title, "Bad &#999999999;");
  assert.match(bingItems[0].snippet, /snip/);
});

test("bing redirect URLs are decoded, plain URLs pass through, junk is dropped", () => {
  const target = "https://example.com/real?x=1";
  const wrapped = `https://cn.bing.com/ck/a?u=a1${Buffer.from(target, "utf8").toString("base64url")}&ntb=1`;
  assert.equal(decodeBingUrl(wrapped), target);
  assert.equal(decodeBingUrl("https://plain.test/p"), "https://plain.test/p");
  assert.equal(decodeBingUrl("/relative/path"), null);
  assert.equal(decodeBingUrl(""), null);
});

// ------------------------------------------------------------------ exa parsing (G6)

test("G6: exa parses SSE frames", () => {
  const { text, format } = extractExaText(contentFrame(EXA_TEXT, "sse"));
  assert.equal(format, "sse");
  const items = parseExaItems(text);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "Node.js");
  assert.equal(items[0].url, "https://nodejs.org/en");
  assert.equal(items[0].date, "2024-01-01");
  assert.match(items[0].snippet, /V8 engine/);
  // Title: N/A falls back to the first body line; entities are decoded
  assert.equal(items[1].title, "Example title line");
  assert.equal(items[1].snippet, "# Example title line Some & body text.");
});

test("G6: exa parses a plain JSON body too", () => {
  const { text, format } = extractExaText(contentFrame(EXA_TEXT, "json"));
  assert.equal(format, "json");
  assert.equal(parseExaItems(text).length, 2);
});

test("G6: failures distinguish 'format changed' from 'genuinely empty'", () => {
  assert.match(extractExaText("").detail, /empty/);
  const rpc = extractExaText(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } }));
  assert.equal(rpc.text, null);
  assert.match(rpc.detail, /upstream JSON-RPC error: boom/);
  assert.match(extractExaText("{not json").detail, /does not parse/);
  assert.match(extractExaText("<html>nope</html>").detail, /no SSE data frame/);
});

test("G6: exa vendor surfaces content-type + first bytes and rotates on", async () => {
  const html = makeRes({ body: "<html>upstream hiccup</html>", contentType: "text/html" });
  await assert.rejects(
    () => exa("q", 3, { fetchImpl: async () => html, timeoutMs: 12000 }),
    (err) => {
      assert.match(err.message, /no usable text/);
      assert.match(err.message, /content-type: text\/html/);
      assert.match(err.message, /upstream hiccup/);
      return true;
    },
  );

  const ok = makeRes({ body: contentFrame(EXA_TEXT, "json") });
  const items = await exa("q", 3, { fetchImpl: async () => ok, timeoutMs: 12000 });
  assert.equal(items.length, 2);
});

test("exa: throttling prose and prose-only answers", async () => {
  const limited = makeRes({ body: sse({ result: { content: [{ text: "You have hit your rate limit, create your own API key" }] } }) });
  await assert.rejects(() => exa("q", 3, { fetchImpl: async () => limited }), /rate limited/);

  const prose = makeRes({ body: sse({ result: { content: [{ text: "Just a normal sentence with no result blocks." }] } }) });
  const items = await exa("q", 3, { fetchImpl: async () => prose });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "Exa result");
});

test("tavily/bing vendors parse realistic bodies", async () => {
  const tv = makeRes({
    payload: { results: [{ title: "T &amp; T", url: "https://t.test", content: "hello <b>world</b>", score: 0.5 }] },
  });
  const tvItems = await tavily("q", 3, { fetchImpl: async () => tv });
  assert.equal(tvItems[0].title, "T & T");
  assert.equal(tvItems[0].snippet, "hello world");

  await assert.rejects(
    () => tavily("q", 3, { fetchImpl: async () => makeRes({ payload: { results: [] } }) }),
    /no results/,
  );

  const bingHtml = `<ol><li class="b_algo"><h2><a href="https://b.test/1">B &amp; B</a></h2><p>snip</p></li></ul>`;
  const bingItems = await bing("q", 3, { fetchImpl: async () => makeRes({ body: bingHtml, contentType: "text/html" }) });
  assert.equal(bingItems.length, 1);
  assert.equal(bingItems[0].title, "B & B");
  assert.equal(bingItems[0].url, "https://b.test/1");

  await assert.rejects(
    () => bing("q", 3, { fetchImpl: async () => makeRes({ body: "<html></html>", contentType: "text/html" }) }),
    /no results \(page layout may have changed\)/,
  );
});

// ------------------------------------------------------------------ cache (S2)

test("S2: cache is capacity-bounded and evicts least-recently-used entries", () => {
  const logs = [];
  const cache = createCache({ ttlMs: 60_000, maxEntries: 3, log: (m) => logs.push(m) });
  cache.set("a", 1);
  cache.set("b", 2);
  cache.set("c", 3);
  assert.equal(cache.get("a"), 1); // refresh "a": "b" is now the oldest
  cache.set("d", 4);
  assert.equal(cache.get("b"), null, "oldest entry must be evicted");
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);
  assert.equal(cache.get("d"), 4);
  assert.equal(cache.stats().size, 3);
  assert.equal(cache.stats().evictions, 1);
  assert.match(logs[0], /evicted least-recently-used/);
});

test("S2: inserting thousands of distinct queries keeps the cache bounded", () => {
  const cache = createCache({ ttlMs: 60_000, maxEntries: 256 });
  for (let i = 0; i < 5000; i += 1) cache.set(cacheKey(`query number ${i}`, 8), { vendor: "exa", items: [] });
  const s = cache.stats();
  assert.equal(s.size, 256);
  assert.equal(s.max, 256);
  assert.equal(s.evictions, 5000 - 256);
  assert.ok(s.size <= s.max);
  // 5000 * ~8KB would be ~40MB unbounded; the cap is what keeps it flat
  console.log(`    cache stats after 5000 distinct queries: ${JSON.stringify(s)}`);
});

test("S2: expiry is enforced on access and by the sweeper (no unref'd timer needed here)", () => {
  let clock = 1_000_000;
  const cache = createCache({ ttlMs: 1000, maxEntries: 10, now: () => clock });
  cache.set("k", "v");
  clock += 999;
  assert.equal(cache.get("k"), "v");
  clock += 2; // now beyond expiresAt
  assert.equal(cache.get("k"), null);
  assert.equal(cache.stats().expired, 1);

  cache.set("a", 1);
  cache.set("b", 2);
  clock += 5000;
  assert.equal(cache.sweep(), 2);
  assert.equal(cache.stats().size, 0);
  assert.equal(cache.stats().swept, 2);
});

test("S2: TTL 0 disables the cache entirely (no writes, no hits)", () => {
  const cache = createCache({ ttlMs: 0, maxEntries: 10 });
  cache.set("k", "v");
  assert.equal(cache.get("k"), null);
  assert.equal(cache.stats().size, 0);
  assert.equal(cache.stats().enabled, false);
  assert.equal(cache.sweep(), 0);
});

// ------------------------------------------------------------------ engine

test("S4: the second identical call is served from the cache without touching upstream", async () => {
  let calls = 0;
  const logs = [];
  const cache = createCache({ ttlMs: 60_000, maxEntries: 8 });
  const engine = createSearchEngine({
    cache,
    vendors: ["exa"],
    registry: { exa: async () => { calls += 1; return [{ title: "t", url: "u", snippet: "s" }]; } },
    log: (m) => logs.push(m),
  });

  const first = await engine.search("Hello  World", 3);
  assert.equal(first.cached, false);
  assert.equal(first.vendor, "exa");
  assert.deepEqual(first.attempts, []);

  const second = await engine.search("hello world", 3); // same key after normalization
  assert.equal(second.cached, true);
  assert.equal(second.vendor, "exa");
  assert.deepEqual(second.attempts, []);
  assert.equal(calls, 1, "upstream must be hit exactly once");
  assert.equal(cache.stats().hits, 1);
  assert.ok(logs.some((l) => /cache hit for/.test(l)), "cache hits must be observable on stderr");
  assert.equal(logs.filter((l) => /vendor exa served/.test(l)).length, 1);

  assert.match(renderResult(second, { query: "hello world" }).split("\n")[0], /\(via exa, cached\)$/);
});

test("concurrent identical calls are coalesced into one upstream request", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const cache = createCache({ ttlMs: 60_000, maxEntries: 8 });
  const engine = createSearchEngine({
    cache,
    vendors: ["exa"],
    registry: {
      exa: async () => {
        calls += 1;
        await gate;
        return [{ title: "t", url: "u", snippet: "s" }];
      },
    },
  });
  const [a, b] = await Promise.all([engine.search("same query", 3), (async () => { release(); return engine.search("same query", 3); })()]);
  release();
  assert.equal(calls, 1);
  assert.equal(a.coalesced, undefined);
  assert.equal(b.coalesced, true);
  assert.match(renderResult(b, { query: "same query" }).split("\n")[0], /shared with a concurrent call/);
});

test("G11: cancelling a request aborts upstream and never populates the cache", async () => {
  let started = 0;
  let sawAbort = false;
  const cache = createCache({ ttlMs: 60_000, maxEntries: 8 });
  const engine = createSearchEngine({
    cache,
    vendors: ["exa"],
    registry: {
      exa: (q, c, ctx) =>
        new Promise((_resolve, reject) => {
          started += 1;
          ctx.signal.addEventListener(
            "abort",
            () => {
              sawAbort = true;
              reject(new CancelledError());
            },
            { once: true },
          );
        }),
    },
  });

  const controller = new AbortController();
  const pending = engine.search("hang", 3, { signal: controller.signal });
  await new Promise((r) => setTimeout(r, 5));
  controller.abort();
  await assert.rejects(pending, (err) => isCancelled(err) && err.name === "CancelledError");
  await new Promise((r) => setTimeout(r, 5));

  assert.equal(started, 1);
  assert.equal(sawAbort, true, "upstream must observe the abort");
  assert.equal(cache.has(cacheBaseKey("hang")), false, "a cancelled search must not be cached");
  assert.equal(cache.stats().size, 0);
  assert.equal(cache.stats().hits, 0);
  assert.equal(engine.stats().inflight, 0, "inflight bookkeeping must be cleaned up");
});

test("the vendor ring reports every attempt when all vendors fail", async () => {
  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 60_000, maxEntries: 8 }),
    vendors: ["exa", "tavily"],
    registry: {
      exa: async () => { throw new Error("HTTP 500"); },
      tavily: async () => { throw new Error("timeout"); },
    },
  });
  const result = await engine.search("q", 3);
  assert.equal(result.vendor, null);
  assert.deepEqual(result.attempts, ["exa: HTTP 500", "tavily: timeout"]);
  assert.equal(engine.stats().size, 0, "a failed search must not be cached");
  const text = renderResult(result, { query: "q" });
  assert.match(text, /All search vendors failed for "q"/);
  assert.match(text, /- exa: HTTP 500\n- tavily: timeout/);
});

test("timeouts are reported as timeouts and the ring moves on", async () => {
  const timeoutErr = Object.assign(new Error("aborted"), { name: "TimeoutError" });
  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 4 }),
    vendors: ["exa", "tavily"],
    fetchImpl: async (url) => {
      if (url.includes("exa")) throw timeoutErr;
      return makeRes({ payload: { results: [{ title: "t", url: "u", content: "c" }] } });
    },
  });
  const result = await engine.search("q", 3);
  assert.equal(result.vendor, "tavily");
  assert.deepEqual(result.attempts, [`exa: ${TIMEOUT_ERROR}`]);
});

test("S1: an invalid timeout can never reach AbortSignal.timeout (no NaN demotion)", async () => {
  assert.throws(() => buildRequestSignal(Number.NaN, null), /invalid timeout/);
  assert.throws(() => buildRequestSignal(0, null), /invalid timeout/);
  assert.throws(() => buildRequestSignal(12000.5, null), /invalid timeout/);
  assert.ok(buildRequestSignal(12000, null) instanceof AbortSignal);
  await assert.rejects(() => http("https://x.test", {}, { timeoutMs: Number.NaN }), /refusing to send request/);
});

test("S1: a validated legal timeout is wired into the request as a real timeout signal", async () => {
  const cfg = parseConfig({ WEBSEARCH_TIMEOUT_MS: "25" });
  assert.equal(cfg.timeoutMs, 25);
  let seenSignal;
  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 2 }),
    vendors: ["exa"],
    timeoutMs: cfg.timeoutMs,
    fetchImpl: async (_url, options) => {
      seenSignal = options.signal;
      throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
    },
  });
  const result = await engine.search("slow", 3);
  assert.ok(seenSignal instanceof AbortSignal, "the vendor request must carry a timeout signal");
  assert.equal(seenSignal.aborted, false, "a legal timeout must not abort the request up front");
  assert.deepEqual(result.attempts, [`exa: ${TIMEOUT_ERROR}`]);
  assert.equal(result.vendor, null);
});

test("S1: the validated timeout deadline really fires", async () => {
  const signal = buildRequestSignal(25, null);
  // AbortSignal.timeout() uses an *unref'd* timer, so a promise waiting only on
  // it can be dropped when the event loop drains (Node 20's test runner aborts
  // the file in that case). Keep the loop ref'd for the duration of this test.
  const fired = await new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(true), { once: true });
    setTimeout(() => resolve(signal.aborted), 1000);
  });
  assert.equal(fired, true);
  assert.equal(signal.reason?.name, "TimeoutError");
});

test("abort beats a same-tick timeout: a cancelled request is never reported as a vendor failure", async () => {
  const controller = new AbortController();
  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 2 }),
    vendors: ["exa"],
    fetchImpl: async () => {
      controller.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    },
  });
  await assert.rejects(() => engine.search("q", 3, { signal: controller.signal }), (err) => isCancelled(err));
});

test("the engine's cache stays bounded across many distinct queries", async () => {
  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 60_000, maxEntries: 8 }),
    vendors: ["exa"],
    registry: { exa: async (q) => [{ title: q, url: "", snippet: "" }] },
  });
  for (let i = 0; i < 40; i += 1) await engine.search(`distinct ${i}`, 1);
  assert.equal(engine.stats().size, 8);
  assert.equal(engine.stats().max, 8);
});

// ------------------------------------------------------------------ render

test("render: format, tags, note line, truncation and the empty-attempts error (G11)", () => {
  const items = [{ title: "T", url: "https://u.test", snippet: "s" }];
  const normal = renderResult({ vendor: "bing", items, attempts: [] }, { query: "q" });
  assert.equal(normal.split("\n")[0], '1 results for "q" (via bing)');
  assert.match(normal, /1\. T\n   https:\/\/u\.test\n   s/);

  const cached = renderResult({ vendor: "bing", items, attempts: [], cached: true }, { query: "q" });
  assert.match(cached.split("\n")[0], /\(via bing, cached\)$/);

  const coalesced = renderResult({ vendor: "bing", items, attempts: [], coalesced: true }, { query: "q" });
  assert.match(coalesced.split("\n")[0], /\(via bing, shared with a concurrent call\)$/);

  const withNote = renderResult({ vendor: "bing", items, attempts: ["exa: timeout"] }, { query: "q" });
  assert.match(withNote, /Note: earlier vendors failed and were skipped — exa: timeout/);

  const truncated = renderResult({ vendor: "bing", items, attempts: [] }, { query: "q", maxChars: 10 });
  assert.equal(truncated, '1 results \n\n[TRUNCATED at 10 chars]');

  const dead = renderResult({ vendor: null, items: [], attempts: [] }, { query: "q" });
  assert.match(dead, /No search vendor could run for "q"/);
  assert.match(dead, /WEBSEARCH_VENDORS/);
  assert.match(dead, /exa, tavily, bing/);
  assert.doesNotMatch(dead, /Attempts:\n- $/);
});

// ------------------------------------------------------------------ handler

const callHandler = async (handler, msg) => {
  await handler.handle(msg);
};

const toolsCall = (handler, id, args, name = "web_search") =>
  callHandler(handler, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("handler: initialize / server-discover / ping / tools-list basics", async () => {
  const { sent, send, log } = collect();
  const handler = createMcpHandler({ config: baseConfig(), engine: stubEngine(async () => ({ vendor: "exa", items: [], attempts: [] })), send, log });
  await callHandler(handler, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal(sent[0].id, 1);
  assert.equal(sent[0].result.serverInfo.name, "websearch-ring");
  assert.equal(sent[0].result.serverInfo.version, pkg.version);
  assert.equal(sent[0].result.protocolVersion, "2024-11-05");

  await callHandler(handler, { jsonrpc: "2.0", id: 2, method: "server/discover" });
  assert.equal(sent[1].result.serverInfo.version, pkg.version);

  await callHandler(handler, { jsonrpc: "2.0", id: 3, method: "ping" });
  assert.deepEqual(sent[2].result, {});

  await callHandler(handler, { jsonrpc: "2.0", id: 4, method: "tools/list" });
  const tool = sent[3].result.tools.find((t) => t.name === "web_search");
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ["query"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(tool.inputSchema.properties.numResults.type, "integer");

  // notifications never get a reply
  await callHandler(handler, { jsonrpc: "2.0", method: "notifications/initialized" });
  await callHandler(handler, { jsonrpc: "2.0", method: "some/other/notification" });
  assert.equal(sent.length, 4);
});

test("handler: error paths use correct JSON-RPC codes", async () => {
  const { sent, send, log } = collect();
  const handler = createMcpHandler({ config: baseConfig(), engine: stubEngine(async () => ({ vendor: "exa", items: [], attempts: [] })), send, log });

  await callHandler(handler, { jsonrpc: "2.0", id: 1, method: "nope/method" });
  assert.equal(sent[0].error.code, METHOD_NOT_FOUND);
  assert.match(sent[0].error.message, /Method not found: nope\/method/);

  await toolsCall(handler, 2, { query: "q" }, "other_tool");
  assert.equal(sent[1].error.code, INVALID_PARAMS);
  assert.match(sent[1].error.message, /unknown tool "other_tool"/);

  await toolsCall(handler, 3, {});
  assert.equal(sent[2].error.code, INVALID_PARAMS);
  assert.match(sent[2].error.message, /"query" must be a non-empty string, received undefined/);

  await toolsCall(handler, 4, { query: "   " });
  assert.match(sent[3].error.message, /non-empty string/);

  await toolsCall(handler, 5, { query: "q".repeat(1001) });
  assert.equal(sent[4].error.code, INVALID_PARAMS);
  assert.match(sent[4].error.message, /is 1001 characters long; the maximum is 1000/);

  await toolsCall(handler, 6, { query: "q", numResults: "3" });
  assert.equal(sent[5].error.code, INVALID_PARAMS);
  assert.match(sent[5].error.message, /"numResults" must be a finite number, received "3"/);

  await toolsCall(handler, 7, "not-an-object");
  assert.match(sent[6].error.message, /"arguments" must be an object/);

  await callHandler(handler, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "web_search", arguments: { query: "q", numResults: Number.NaN } } });
  assert.match(sent[7].error.message, /received NaN/);

  // PARSE_ERROR is produced by the stdio layer, not the handler
  assert.equal(PARSE_ERROR, -32700);
});

test("G7: numResults is truncated and clamped instead of silently defaulted", async () => {
  const { sent, send, log } = collect();
  const seen = [];
  const engine = stubEngine(async (_q, count) => {
    seen.push(count);
    return { vendor: "exa", items: [], attempts: [] };
  });
  const handler = createMcpHandler({ config: baseConfig(), engine, send, log });

  await toolsCall(handler, 1, { query: "q", numResults: 3.7 });
  await toolsCall(handler, 2, { query: "q2", numResults: 0 });
  await toolsCall(handler, 3, { query: "q3", numResults: 99 });
  await toolsCall(handler, 4, { query: "q4", numResults: -5 });
  await toolsCall(handler, 5, { query: "q5" });
  await toolsCall(handler, 6, { query: "q6", numResults: "4" });
  assert.deepEqual(seen, [3, 1, 20, 1, 8]);
  assert.equal(sent[5].error.code, INVALID_PARAMS, "a string must be rejected, not coerced");

  assert.deepEqual(parseNumResults(undefined), { value: 8, requested: 8, error: null });
  assert.equal(parseNumResults(2.999).value, 2);
  assert.equal(Number.isInteger(parseNumResults(7.5).value), true);
  assert.equal(describeValue([1, 2]), "array [1,2]");
  assert.equal(describeValue(undefined), "undefined");
  assert.equal(describeValue(null), "null");
  assert.equal(describeValue(true), "true");
  assert.match(describeValue({ a: 1 }), /^object /);
});

test("handler: a misconfigured server answers tools/call with the configuration error (S1)", async () => {
  const config = parseConfig({ WEBSEARCH_TIMEOUT_MS: "12s", WEBSEARCH_CACHE_MAX: "lots" });
  const { sent, send, log } = collect();
  let searched = false;
  const handler = createMcpHandler({
    config,
    engine: stubEngine(async () => {
      searched = true;
      return { vendor: "exa", items: [], attempts: [] };
    }),
    send,
    log,
  });

  await callHandler(handler, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(sent[0].result.serverInfo.version, pkg.version, "initialize must still work");

  await toolsCall(handler, 2, { query: "q" });
  assert.equal(sent[1].result.isError, true);
  assert.match(sent[1].result.content[0].text, /WEBSEARCH_TIMEOUT_MS="12s"/);
  assert.match(sent[1].result.content[0].text, /WEBSEARCH_CACHE_MAX="lots"/);
  assert.doesNotMatch(sent[1].result.content[0].text, /All search vendors failed/);
  assert.equal(searched, false, "no vendor may run while the configuration is broken");

  // G11: an all-unknown vendor list is a configuration error that names the legal range
  const vendors = parseConfig({ WEBSEARCH_VENDORS: "nonsense" });
  const cfg2 = parseConfig({ WEBSEARCH_VENDORS: "nonsense" });
  assert.equal(vendors.ok, false);
  assert.match(formatConfigError(cfg2), /valid names are exa, tavily, bing/);
});

test("handler: success and total-failure results", async () => {
  const { sent, send, log } = collect();
  const good = createMcpHandler({
    config: baseConfig(),
    engine: stubEngine(async () => ({ vendor: "exa", items: [{ title: "T", url: "u", snippet: "s" }], attempts: [] })),
    send,
    log,
  });
  await toolsCall(good, 1, { query: "q" });
  assert.equal(sent[0].result.isError, false);
  assert.match(sent[0].result.content[0].text, /^1 results for "q" \(via exa\)/);

  const bad = createMcpHandler({
    config: baseConfig(),
    engine: stubEngine(async () => ({ vendor: null, items: [], attempts: ["exa: HTTP 503"] })),
    send,
    log,
  });
  await toolsCall(bad, 2, { query: "q" });
  assert.equal(sent[1].result.isError, true);
  assert.match(sent[1].result.content[0].text, /All search vendors failed/);

  const boom = createMcpHandler({
    config: baseConfig(),
    engine: stubEngine(async () => {
      throw new Error("unexpected");
    }),
    send,
    log,
  });
  await toolsCall(boom, 3, { query: "q" });
  assert.equal(sent[2].result.isError, true);
  assert.match(sent[2].result.content[0].text, /web_search failed: unexpected/);
});

test("G11: notifications/cancelled aborts the in-flight call and sends no reply", async () => {
  const { sent, send, log } = collect();
  let aborted = false;
  let sawSignal;
  const engine = stubEngine(
    (_q, _c, { signal }) =>
      new Promise((_resolve, reject) => {
        sawSignal = signal;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new CancelledError());
          },
          { once: true },
        );
      }),
  );
  const handler = createMcpHandler({ config: baseConfig(), engine, send, log });

  const inflight = toolsCall(handler, 9, { query: "hang" });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(handler.pendingCalls.has(9), true);

  await callHandler(handler, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } });
  await inflight;

  assert.equal(aborted, true, "the engine must see the abort");
  assert.equal(sawSignal.aborted, true);
  assert.deepEqual(sent, [], "a cancelled request must not produce a response");
  assert.equal(handler.pendingCalls.has(9), false, "bookkeeping must be cleaned up");

  // cancelling something that is not in flight is harmless
  await callHandler(handler, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 4242 } });
  await callHandler(handler, { jsonrpc: "2.0", method: "notifications/cancelled" });
  assert.deepEqual(sent, []);
});

test("handler: a tools/call without an id is ignored instead of answering with id null", async () => {
  const { sent, send, log } = collect();
  const handler = createMcpHandler({ config: baseConfig(), engine: stubEngine(async () => ({ vendor: "exa", items: [], attempts: [] })), send, log });
  await callHandler(handler, { jsonrpc: "2.0", method: "tools/call", params: { name: "web_search", arguments: { query: "q" } } });
  assert.deepEqual(sent, []);
});

test("handler: abortAll cancels every registered in-flight call", async () => {
  const { sent, send, log } = collect();
  const aborted = [];
  const engine = stubEngine(
    (q, _c, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted.push(q);
            reject(new CancelledError());
          },
          { once: true },
        );
      }),
  );
  const handler = createMcpHandler({ config: baseConfig(), engine, send, log });
  const a = toolsCall(handler, 11, { query: "one" });
  const b = toolsCall(handler, 12, { query: "two" });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(handler.pendingCalls.size, 2);
  assert.deepEqual(handler.abortAll("stdin closed"), [11, 12]);
  await Promise.all([a, b]);
  assert.deepEqual(aborted.sort(), ["one", "two"]);
  assert.deepEqual(sent, [], "aborted calls must not be answered");
  assert.equal(handler.pendingCalls.size, 0);
  assert.deepEqual(handler.abortAll(), []);
});

test("readBody: caps upstream bodies (content-length and streaming)", async () => {
  assert.equal(MAX_BODY_BYTES, 5 * 1024 * 1024);

  // content-length declared too large → reject before reading
  const big = {
    headers: { get: (k) => (k.toLowerCase() === "content-length" ? String(MAX_BODY_BYTES + 1) : null) },
  };
  await assert.rejects(() => readBody(big), /response body too large/);

  // small body passes through
  const ok = makeRes({ body: "hello" });
  assert.equal(await readBody(ok), "hello");

  // body larger than the cap (no content-length) → reject
  const huge = makeRes({ body: "x".repeat(MAX_BODY_BYTES + 1) });
  await assert.rejects(() => readBody(huge), /response body too large/);
});

test("exa: the API key is sent in the x-api-key header only (never in the URL)", async () => {
  let seenUrl;
  let seenHeaders;
  const ok = makeRes({ body: contentFrame(EXA_TEXT, "json") });
  await exa("q", 3, {
    exaApiKey: "secret-key",
    fetchImpl: async (url, options) => {
      seenUrl = url;
      seenHeaders = options.headers;
      return ok;
    },
  });
  assert.equal(seenUrl, "https://mcp.exa.ai/mcp", "API key must never travel in the URL");
  assert.equal(seenHeaders["x-api-key"], "secret-key", "key must travel in x-api-key header");

  // keyless: no header, no query param
  let keylessHeaders;
  await exa("q", 3, {
    fetchImpl: async (url, options) => {
      keylessHeaders = options.headers;
      assert.equal(url, "https://mcp.exa.ai/mcp");
      return ok;
    },
  });
  assert.equal(keylessHeaders["x-api-key"], undefined);
});

test("semaphore: bounds concurrency, queues the excess, and drains in FIFO order", async () => {
  const sem = createSemaphore(2);
  const order = [];
  const task = (name, ms) =>
    sem.acquire().then(async () => {
      order.push(`start:${name}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end:${name}`);
      sem.release();
    });
  assert.equal(sem.active, 0);
  await Promise.all([task("a", 20), task("b", 10), task("c", 1)]);
  // only 2 ran concurrently: "c" must start after one of a/b finished
  assert.ok(order.indexOf("start:c") > order.indexOf("start:a"));
  assert.equal(sem.active, 0, "all slots released");
  assert.equal(sem.queued, 0);
});

test("engine: exceeding maxInflight queues instead of rejecting, and logs the hint", async () => {
  const logs = [];
  let concurrent = 0;
  let peak = 0;
  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 4 }),
    vendors: ["exa"],
    maxInflight: 2,
    registry: {
      exa: async (q) => {
        concurrent += 1;
        peak = Math.max(peak, concurrent);
        await new Promise((r) => setTimeout(r, 10));
        concurrent -= 1;
        return [{ title: q, url: "", snippet: "" }];
      },
    },
    log: (m) => logs.push(m),
  });
  // 5 distinct queries, cap 2
  await Promise.all([1, 2, 3, 4, 5].map((i) => engine.search(`q${i}`, 1)));
  assert.ok(peak <= 2, `peak concurrency ${peak} must be <= 2`);
  assert.ok(logs.some((l) => /concurrency limit reached/.test(l)), "the queue hint must be logged");
});

test("G12: cancelling one coalesced waiter must not fail the other waiters", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 60_000, maxEntries: 8 }),
    vendors: ["exa"],
    registry: {
      exa: async () => {
        calls += 1;
        await gate;
        return [{ title: "t", url: "u", snippet: "s" }];
      },
    },
  });

  const acA = new AbortController();
  const a = engine.search("same", 3, { signal: acA.signal });
  const b = engine.search("same", 3); // no signal
  await new Promise((r) => setTimeout(r, 5));
  acA.abort(); // cancel only A
  await assert.rejects(a, (err) => isCancelled(err));
  release();
  const result = await b; // B must still succeed
  assert.equal(result.vendor, "exa");
  assert.equal(result.items.length, 1);
});

test("G8: importing index.js has no side effects", () => {
  assert.equal(invokedDirectly, false);
  assert.equal(isDirectInvocation(), false);
  assert.equal(isDirectInvocation(undefined), false);
  const selfUrl = new URL("../index.js", import.meta.url);
  assert.equal(isDirectInvocation(fileURLToPath(selfUrl), selfUrl.href), true);
  assert.equal(isDirectInvocation("C:\\elsewhere\\index.js", selfUrl.href), false);
});

// ------------------------------------------------------------------ v1.2.3 hardening tests

test("readBody: streams real fetch Responses incrementally and cancels on oversize", async () => {
  let chunksPulled = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      controller.enqueue(new Uint8Array(64).fill(97));
    },
    cancel() {
      cancelled = true;
    },
  });
  const realRes = new Response(stream);
  assert.equal(typeof realRes.text, "function", "real Response has text() — streaming must still take precedence");
  await assert.rejects(() => readBody(realRes, 100), /response body too large: > 100 bytes/);
  assert.equal(cancelled, true, "oversized stream must be cancelled");
  assert.equal(chunksPulled, 2, "must stop reading immediately once cap is crossed");

  // Timeout / abort errors during body read normalize to TIMEOUT_ERROR / CancelledError
  const timeoutStream = new ReadableStream({
    pull() {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    },
  });
  await assert.rejects(() => readBody(new Response(timeoutStream)), { message: TIMEOUT_ERROR });

  const ac = new AbortController();
  ac.abort();
  const abortStream = new ReadableStream({
    pull() {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    },
  });
  await assert.rejects(() => readBody(new Response(abortStream), 100, { signal: ac.signal }), (e) => isCancelled(e));
});

test("vendors: non-2xx responses cancel their body streams to avoid leaking sockets", async () => {
  const cases = [
    [exa, "exa", {}],
    [tavily, "tavily", {}],
    [bing, "bing", {}],
    [duckduckgo, "duckduckgo", {}],
    [searxng, "searxng", { searxngUrl: "https://searx.example.com" }],
    [brave, "brave", { braveApiKey: "brave-test-key" }],
  ];
  for (const [fn, name, extraCtx] of cases) {
    let cancelled = false;
    const res = {
      ok: false,
      status: 503,
      headers: { get: () => null },
      body: { cancel: async () => { cancelled = true; } },
    };
    await assert.rejects(() => fn("q", 3, { ...extraCtx, fetchImpl: async () => res }), /HTTP 503/, name);
    assert.equal(cancelled, true, `${name} must cancel non-2xx response body`);
  }
});

test("exa: MCP isError=true and SSE JSON-RPC errors trigger failover instead of caching", async () => {
  const jsonErr = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { isError: true, content: [{ type: "text", text: "Invalid API key" }] },
  });
  const parsedJson = extractExaText(jsonErr);
  assert.equal(parsedJson.text, null);
  assert.match(parsedJson.detail, /upstream tool error: Invalid API key/);

  const sseToolErr = sse({
    jsonrpc: "2.0",
    id: 1,
    result: { isError: true, content: [{ type: "text", text: "Upstream boom" }] },
  });
  assert.match(extractExaText(sseToolErr).detail, /upstream tool error: Upstream boom/);

  const sseRpcErr = sse({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Bad request" } });
  assert.match(extractExaText(sseRpcErr).detail, /upstream JSON-RPC error: Bad request/);

  const cache = createCache({ ttlMs: 60_000, maxEntries: 8 });
  const engine = createSearchEngine({
    cache,
    vendors: ["exa", "tavily"],
    fetchImpl: async (url) => {
      if (url.includes("exa")) return makeRes({ body: jsonErr });
      return makeRes({ payload: { results: [{ title: "Fallback", url: "https://t.test", content: "ok" }] } });
    },
  });
  const res = await engine.search("q", 3);
  assert.equal(res.vendor, "tavily", "exa isError must fail over to tavily");
  assert.match(res.attempts[0], /upstream tool error: Invalid API key/);
});

test("exa & entities: preserves angle brackets in plain text, handles CRLF and count cap", () => {
  assert.equal(decodeEntities("if a < b and c > d"), "if a < b and c > d");
  assert.equal(decodeEntities("<p>foo</p><p>bar</p>"), "foo bar");

  const crlf = [
    "Title: C++ std::vector<int> &amp; React <Suspense>",
    "URL: https://cpp.test/1",
    "Published Date: 2025-05-01",
    "Text:",
    "Use std::vector<int> when a < b and c > d.",
    "---",
    "Title: Second",
    "URL: https://cpp.test/2",
    "Body two",
  ].join("\r\n");
  const all = parseExaItems(crlf);
  assert.equal(all.length, 2);
  assert.equal(all[0].title, "C++ std::vector<int> & React <Suspense>");
  assert.equal(all[0].date, "2025-05-01");
  assert.match(all[0].snippet, /std::vector<int> when a < b and c > d/);
  assert.equal(parseExaItems(crlf, 1).length, 1);
});

test("bing: decodes HTML-escaped &amp;u=a1 redirect links, multi-class b_algo, and nested lists", () => {
  const target = "https://example.com/a?x=1&y=2";
  const b64 = Buffer.from(target, "utf8").toString("base64url");
  const htmlEscapedHref = `https://cn.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1${b64}&amp;ntb=1`;
  assert.equal(decodeBingUrl(htmlEscapedHref), target);
  assert.equal(decodeBingUrl("https://example.com/p?a=1&amp;b=2"), "https://example.com/p?a=1&b=2");

  // Non-http base64 payload (e.g. javascript:) must be rejected
  const jsPayload = Buffer.from("javascript:alert(1)", "utf8").toString("base64url");
  assert.equal(decodeBingUrl(`https://cn.bing.com/ck/a?u=a1${jsPayload}`), `https://cn.bing.com/ck/a?u=a1${jsPayload}`);

  const html = [
    `<ol id="b_results">`,
    `<li class="b_algo b_vtl_deeplinks">`,
    `<h2><a href="${htmlEscapedHref}">Nested &amp; Multi</a></h2>`,
    `<ul><li><a href="https://sub.test">Sub</a></li></ul>`,
    `<div class="b_caption"><p>Real snippet after nested list</p></div>`,
    `</li>`,
    `<li class="b_algo"><h2><a href="https://two.test">Two</a></h2><p>Second</p></li>`,
    `</ol>`,
  ].join("");
  const items = parseBingResults(html, 5);
  assert.equal(items.length, 2);
  assert.equal(items[0].url, target);
  assert.equal(items[0].title, "Nested & Multi");
  assert.equal(items[0].snippet, "Real snippet after nested list");
  assert.equal(items[1].url, "https://two.test");
});

test("tavily: tolerates malformed results arrays, null entries, and enforces count", () => {
  assert.deepEqual(parseTavilyResults({ results: "not-an-array" }), []);
  const items = parseTavilyResults(
    { results: [null, { title: "A", url: "https://a.test", content: "c1" }, { title: "B", url: "https://b.test", content: "c2" }] },
    1,
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "A");
});

test("config: trims header strings, rejects embedded newlines, normalizes -0", () => {
  const trimmed = parseConfig({
    EXA_API_KEY: "  exa-secret  \n",
    TAVILY_API_KEY: "\ttav-secret ",
    WEBSEARCH_UA: " CustomUA/1.0 ",
    WEBSEARCH_TTL_MS: "-0",
  });
  assert.equal(trimmed.ok, true);
  assert.equal(trimmed.exaApiKey, "exa-secret");
  assert.equal(trimmed.tavilyApiKey, "tav-secret");
  assert.equal(trimmed.ua, "CustomUA/1.0");
  assert.equal(Object.is(trimmed.ttlMs, 0), true);

  const badHeader = parseConfig({ EXA_API_KEY: "line1\nline2", WEBSEARCH_UA: "ua\r\ninjected" });
  assert.equal(badHeader.ok, false);
  assert.equal(badHeader.errors.length, 2);
  assert.match(badHeader.errors[0], /WEBSEARCH_UA.*newline/);
  assert.match(badHeader.errors[1], /EXA_API_KEY.*newline/);
});

test("cache: sweeps expired entries before evicting still-valid LRU entries", () => {
  let clock = 1000;
  const cache = createCache({ ttlMs: 1000, maxEntries: 2, now: () => clock });
  cache.set("A", "valA"); // expires at 2000
  clock = 1500;
  cache.set("B", "valB"); // expires at 2500
  clock = 1900;
  assert.equal(cache.get("A"), "valA"); // refreshes A to tail; order is [B, A]
  clock = 2100; // A is now expired (2100 > 2000), B is still valid (2100 <= 2500)
  assert.equal(cache.has("A"), false);
  cache.set("C", "valC"); // must sweep expired A instead of evicting valid B
  assert.equal(cache.get("B"), "valB", "still-valid B must not be evicted while A is expired");
  assert.equal(cache.get("C"), "valC");
  assert.equal(cache.stats().evictions, 0);
});

test("semaphore & engine: queued abort exits queue, no false limit log, pre-aborted short-circuits", async () => {
  const sem = createSemaphore(1);
  await sem.acquire();
  const ac = new AbortController();
  const queued = sem.acquire(ac.signal);
  assert.equal(sem.queued, 1);
  ac.abort();
  await assert.rejects(queued, (e) => isCancelled(e));
  assert.equal(sem.queued, 0, "aborted waiter must be removed from queue immediately");
  sem.release();

  // Exact maxInflight concurrent requests (0 queued) must NOT log concurrency limit reached
  const logs = [];
  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 60_000, maxEntries: 8 }),
    vendors: ["exa"],
    maxInflight: 2,
    registry: {
      exa: async (q) => {
        await new Promise((r) => setTimeout(r, 15));
        return [{ title: q, url: "", snippet: "" }];
      },
    },
    log: (m) => logs.push(m),
  });
  await Promise.all([engine.search("a", 1), engine.search("b", 1)]);
  assert.equal(logs.some((l) => /concurrency limit reached/.test(l)), false);

  // Pre-aborted signal must not hit cache or start upstream
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => engine.search("a", 1, { signal: preAborted.signal }), (e) => isCancelled(e));

  // Vendor throwing CancelledError without controller abort must NOT recurse infinitely
  let boomCalls = 0;
  const badVendorEngine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 2 }),
    vendors: ["exa"],
    registry: {
      exa: async () => {
        boomCalls += 1;
        throw new CancelledError("bogus vendor cancel");
      },
    },
  });
  await assert.rejects(() => badVendorEngine.search("x", 1), (e) => isCancelled(e));
  assert.equal(boomCalls, 1, "must not recurse infinitely when vendor throws CancelledError");
});

test("render: caps failure text at maxChars and never splits UTF-16 surrogate pairs", () => {
  const emoji = "😀".repeat(10); // 20 UTF-16 code units
  const cut = renderResult(
    { vendor: null, items: [], attempts: [`exa: ${emoji}`] },
    { query: "q", maxChars: 45 },
  );
  assert.match(cut, /\[TRUNCATED at 45 chars\]$/);
  const head = cut.split("\n\n[TRUNCATED")[0];
  const lastCode = head.charCodeAt(head.length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, "must not end on a lone high surrogate");
});

test("handler: strict JSON-RPC validation, additionalProperties, notifications, protocolVersion", async () => {
  const { sent, send, log } = collect();
  const handler = createMcpHandler({
    config: baseConfig(),
    engine: stubEngine(async () => ({ vendor: "exa", items: [], attempts: [] })),
    send,
    log,
  });

  // Missing / non-string method → -32600 Invalid Request
  await callHandler(handler, { jsonrpc: "2.0", id: 1 });
  assert.equal(sent[0].error.code, INVALID_REQUEST);
  await callHandler(handler, { jsonrpc: "2.0", id: 2, method: 123 });
  assert.equal(sent[1].error.code, INVALID_REQUEST);

  // Unknown tool arguments rejected (matches additionalProperties: false)
  await toolsCall(handler, 3, { query: "hi", limit: 5 });
  assert.equal(sent[2].error.code, INVALID_PARAMS);
  assert.match(sent[2].error.message, /unexpected argument\(s\) "limit"/);

  // Protocol version negotiation: supported version echoed, unsupported falls back
  await callHandler(handler, { jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0] } });
  assert.equal(sent[3].result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
  await callHandler(handler, { jsonrpc: "2.0", id: 5, method: "initialize", params: { protocolVersion: "9999-01-01" } });
  assert.equal(sent[4].result.protocolVersion, DEFAULT_PROTOCOL_VERSION);

  // Notifications without id must never produce responses even for ping/tools/list/initialize
  const countBefore = sent.length;
  await callHandler(handler, { jsonrpc: "2.0", method: "ping" });
  await callHandler(handler, { jsonrpc: "2.0", method: "tools/list" });
  await callHandler(handler, { jsonrpc: "2.0", method: "initialize" });
  assert.equal(sent.length, countBefore);
});

test("isDirectInvocation: matches symlinks and Windows path case", () => {
  const selfUrl = new URL("../index.js", import.meta.url);
  const selfPath = fileURLToPath(selfUrl);
  if (process.platform === "win32") {
    assert.equal(isDirectInvocation(selfPath.toLowerCase(), selfUrl.href), true);
    assert.equal(isDirectInvocation(selfPath.toUpperCase(), selfUrl.href), true);
  }
  const dir = mkdtempSync(join(tmpdir(), "websearch-ring-link-"));
  const linkPath = join(dir, "websearch-ring-bin.js");
  try {
    try {
      symlinkSync(selfPath, linkPath);
    } catch {
      // Unprivileged Windows environments without Developer Mode may disallow file symlinks
      return;
    }
    assert.equal(isDirectInvocation(linkPath, selfUrl.href), true, "symlink invocation must be recognized");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startServer: embedded custom streams flush replies and clean up without exiting process", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (c) => chunks.push(c.toString()));
  const srv = startServer({ env: {}, input, output, logger: () => {} });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
  input.end();
  await srv.close();
  const parsed = JSON.parse(chunks.join("").trim());
  assert.equal(parsed.id, 1);
  assert.deepEqual(parsed.result, {});
});

// ------------------------------------------------------------------ v1.3.0 upgrade tests

test("v1.3.0 config: circuit breaker, regional Bing, SearXNG URL, Brave API key, and new vendors", () => {
  const valid = parseConfig({
    WEBSEARCH_VENDORS: "duckduckgo, searxng, brave",
    WEBSEARCH_COOLDOWN_MS: "0",
    WEBSEARCH_FAILURE_THRESHOLD: "5",
    WEBSEARCH_BING_HOST: "  WWW.BING.COM ",
    WEBSEARCH_LANG: "  en-US,en;q=0.9  ",
    SEARXNG_URL: "  https://search.example.org/sub///  ",
    BRAVE_API_KEY: "  BSA-secret-123  ",
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.deepEqual(valid.vendors, ["duckduckgo", "searxng", "brave"]);
  assert.equal(valid.cooldownMs, 0);
  assert.equal(valid.failureThreshold, 5);
  assert.equal(valid.bingHost, "www.bing.com");
  assert.equal(valid.lang, "en-US,en;q=0.9");
  assert.equal(valid.searxngUrl, "https://search.example.org/sub");
  assert.equal(valid.braveApiKey, "BSA-secret-123");
  assert.equal(valid.sources.WEBSEARCH_COOLDOWN_MS, "env");
  assert.equal(valid.sources.WEBSEARCH_FAILURE_THRESHOLD, "env");
  assert.equal(valid.sources.WEBSEARCH_BING_HOST, "env");
  assert.equal(valid.sources.WEBSEARCH_LANG, "env");
  assert.equal(valid.sources.SEARXNG_URL, "env");
  assert.equal(valid.sources.BRAVE_API_KEY, "env");

  // Invalid host, URL protocols, newlines
  const badBing = parseConfig({ WEBSEARCH_BING_HOST: "https://www.bing.com/search" });
  assert.equal(badBing.ok, false);
  assert.equal(badBing.bingHost, DEFAULT_BING_HOST);
  assert.match(badBing.errors[0], /WEBSEARCH_BING_HOST.*not a valid hostname/);

  const badSearxProto = parseConfig({ SEARXNG_URL: "ftp://searx.local" });
  assert.equal(badSearxProto.ok, false);
  assert.equal(badSearxProto.searxngUrl, null);
  assert.match(badSearxProto.errors[0], /SEARXNG_URL.*unsupported protocol/);

  const badSearxSyntax = parseConfig({ SEARXNG_URL: "not-a-url" });
  assert.equal(badSearxSyntax.ok, false);
  assert.match(badSearxSyntax.errors[0], /SEARXNG_URL.*not a valid URL/);

  const badNewlines = parseConfig({
    WEBSEARCH_LANG: "en-US\r\nX-Injected: 1",
    BRAVE_API_KEY: "key1\nkey2",
    SEARXNG_URL: "https://searx.local\n/evil",
  });
  assert.equal(badNewlines.ok, false);
  assert.equal(badNewlines.errors.length, 3);
  assert.match(badNewlines.errors.join("\n"), /WEBSEARCH_LANG.*newline/);
  assert.match(badNewlines.errors.join("\n"), /BRAVE_API_KEY.*newline/);
  assert.match(badNewlines.errors.join("\n"), /SEARXNG_URL.*newline/);

  assert.equal(isValidDomain("github.com"), true);
  assert.equal(isValidDomain("sub.docs.example.co.uk"), true);
  assert.equal(isValidDomain("localhost"), false);
  assert.equal(isValidDomain("https://github.com"), false);
  assert.equal(isValidDomain("github.com/org"), false);
  assert.equal(isValidDomain("127.0.0.1"), false);
  assert.equal(isValidDomain("-bad.com"), false);
});

test("v1.3.0 MCP annotations and filter inputSchema are exposed via tools/list", async () => {
  const { sent, send, log } = collect();
  const handler = createMcpHandler({
    config: baseConfig(),
    engine: stubEngine(async () => ({ vendor: "exa", items: [], attempts: [] })),
    send,
    log,
  });
  await callHandler(handler, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tool = sent[0].result.tools.find((t) => t.name === "web_search");
  assert.ok(tool);
  assert.deepEqual(tool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
  assert.equal(tool.inputSchema.properties.includeDomains.type, "array");
  assert.equal(tool.inputSchema.properties.includeDomains.maxItems, MAX_FILTER_DOMAINS);
  assert.equal(tool.inputSchema.properties.excludeDomains.type, "array");
  assert.equal(tool.inputSchema.properties.excludeDomains.maxItems, MAX_FILTER_DOMAINS);
  assert.deepEqual(tool.inputSchema.properties.recency.enum, VALID_RECENCY);
});

test("v1.3.0 filters: parseSearchFilters and tools/call enforce strict -32602 validation", async () => {
  assert.deepEqual(parseSearchFilters({}), { value: null, error: null });
  assert.deepEqual(
    parseSearchFilters({
      includeDomains: [" GitHub.COM ", "nodejs.org", "github.com"],
      excludeDomains: ["Pinterest.com"],
      recency: "week",
    }),
    {
      value: {
        includeDomains: ["github.com", "nodejs.org"],
        excludeDomains: ["pinterest.com"],
        recency: "week",
      },
      error: null,
    },
  );
  // Empty arrays with no recency normalize cleanly to null
  assert.deepEqual(parseSearchFilters({ includeDomains: [], excludeDomains: [] }), { value: null, error: null });

  const { sent, send, log } = collect();
  const received = [];
  const handler = createMcpHandler({
    config: baseConfig(),
    engine: stubEngine(async (q, count, opts) => {
      received.push({ q, count, filters: opts.filters ?? null });
      return { vendor: "exa", items: [{ title: "ok", url: "https://github.com/a", snippet: "s" }], attempts: [] };
    }),
    send,
    log,
  });

  const badCases = [
    [{ query: "q", includeDomains: "github.com" }, /"includeDomains" must be an array/],
    [{ query: "q", includeDomains: null }, /"includeDomains" must be an array/],
    [{ query: "q", excludeDomains: 123 }, /"excludeDomains" must be an array/],
    [{ query: "q", includeDomains: [123] }, /entries must be non-empty domain strings/],
    [{ query: "q", includeDomains: ["https://github.com"] }, /invalid domain/],
    [{ query: "q", includeDomains: ["github.com/path"] }, /invalid domain/],
    [{ query: "q", excludeDomains: ["bad host.com"] }, /invalid domain/],
    [
      { query: "q", includeDomains: Array.from({ length: MAX_FILTER_DOMAINS + 1 }, (_, i) => `d${i}.example.com`) },
      /maximum is 20/,
    ],
    [{ query: "q", recency: "hour" }, /"recency" must be one of day, week, month, year/],
    [{ query: "q", recency: null }, /"recency" must be one of/],
    [{ query: "q", recency: 7 }, /"recency" must be one of/],
  ];

  let id = 1;
  for (const [args, pattern] of badCases) {
    await toolsCall(handler, id, args);
    const reply = sent[sent.length - 1];
    assert.equal(reply.error?.code, INVALID_PARAMS, `case ${id} must return -32602`);
    assert.match(reply.error.message, pattern);
    id += 1;
  }
  assert.equal(received.length, 0, "invalid filters must never reach the search engine");

  // Valid filtered call reaches engine with normalized filters
  await toolsCall(handler, 100, {
    query: "node",
    numResults: 4,
    includeDomains: ["NodeJS.org", "github.com"],
    excludeDomains: ["spam.example.com"],
    recency: "month",
  });
  assert.equal(sent[sent.length - 1].result.isError, false);
  assert.deepEqual(received[0], {
    q: "node",
    count: 4,
    filters: {
      includeDomains: ["nodejs.org", "github.com"],
      excludeDomains: ["spam.example.com"],
      recency: "month",
    },
  });
});

test("v1.3.0 filters: payload mapping across all 6 vendors (Exa, Tavily, Bing, DuckDuckGo, SearXNG, Brave)", async () => {
  assert.equal(
    applyDomainFiltersToQuery("rust async", { includeDomains: ["docs.rs"], excludeDomains: ["spam.test"] }),
    "rust async site:docs.rs -site:spam.test",
  );
  assert.equal(
    applyDomainFiltersToQuery("rust async", {
      includeDomains: ["docs.rs", "rust-lang.org"],
      excludeDomains: ["a.test", "b.test"],
    }),
    "rust async (site:docs.rs OR site:rust-lang.org) -site:a.test -site:b.test",
  );

  const fixedNow = Date.UTC(2026, 5, 15, 12, 0, 0);
  const filters = {
    includeDomains: ["github.com", "nodejs.org"],
    excludeDomains: ["spam.test"],
    recency: "week",
  };

  // 1. Exa
  let exaBody;
  await exa("node release", 5, {
    filters,
    now: () => fixedNow,
    fetchImpl: async (_url, opts) => {
      exaBody = JSON.parse(opts.body);
      return makeRes({ body: contentFrame(EXA_TEXT, "json") });
    },
  });
  assert.deepEqual(exaBody.params.arguments.includeDomains, ["github.com", "nodejs.org"]);
  assert.deepEqual(exaBody.params.arguments.excludeDomains, ["spam.test"]);
  assert.equal(exaBody.params.arguments.startPublishedDate, new Date(fixedNow - 7 * 86_400_000).toISOString());

  // 2. Tavily
  let tavilyBody;
  await tavily("node release", 5, {
    filters,
    fetchImpl: async (_url, opts) => {
      tavilyBody = JSON.parse(opts.body);
      return makeRes({ payload: { results: [{ title: "T", url: "https://nodejs.org", content: "ok" }] } });
    },
  });
  assert.deepEqual(tavilyBody.include_domains, ["github.com", "nodejs.org"]);
  assert.deepEqual(tavilyBody.exclude_domains, ["spam.test"]);
  assert.equal(tavilyBody.time_range, "week");

  // 3. Bing (recency day/week/month -> ez1/ez2/ez3, year omits filters param; plus custom bingHost & lang)
  const bingSeen = [];
  for (const [recency, expectedFilter] of [
    ["day", 'ex1:"ez1"'],
    ["week", 'ex1:"ez2"'],
    ["month", 'ex1:"ez3"'],
    ["year", null],
  ]) {
    await bing("node release", 3, {
      bingHost: "www.bing.com",
      lang: "en-US,en;q=0.9",
      filters: { ...filters, recency },
      fetchImpl: async (url, opts) => {
        bingSeen.push({ url, headers: opts.headers });
        return makeRes({
          body: `<li class="b_algo"><h2><a href="https://nodejs.org">Node</a></h2><p>ok</p></li>`,
          contentType: "text/html",
        });
      },
    });
    const last = bingSeen[bingSeen.length - 1];
    const parsed = new URL(last.url);
    assert.equal(parsed.hostname, "www.bing.com");
    assert.equal(parsed.searchParams.get("q"), "node release (site:github.com OR site:nodejs.org) -site:spam.test");
    assert.equal(parsed.searchParams.get("filters"), expectedFilter);
    assert.equal(last.headers["Accept-Language"], "en-US,en;q=0.9");
  }

  // 4. DuckDuckGo
  let ddgUrl;
  let ddgHeaders;
  const ddgHtml = `<div class="result"><a class="result__a" href="https://nodejs.org">Node</a><a class="result__snippet">ok</a></div>`;
  await duckduckgo("node release", 3, {
    lang: "en-GB",
    filters: { includeDomains: ["nodejs.org"], excludeDomains: ["spam.test"], recency: "month" },
    fetchImpl: async (url, opts) => {
      ddgUrl = new URL(url);
      ddgHeaders = opts.headers;
      return makeRes({ body: ddgHtml, contentType: "text/html" });
    },
  });
  assert.equal(ddgUrl.origin + ddgUrl.pathname, "https://html.duckduckgo.com/html/");
  assert.equal(ddgUrl.searchParams.get("q"), "node release site:nodejs.org -site:spam.test");
  assert.equal(ddgUrl.searchParams.get("df"), "m");
  assert.equal(ddgHeaders["Accept-Language"], "en-GB");

  // 5. SearXNG
  let searxUrl;
  await searxng("node release", 3, {
    searxngUrl: "https://searx.example.org/",
    filters: { includeDomains: ["nodejs.org"], excludeDomains: ["spam.test"], recency: "year" },
    fetchImpl: async (url) => {
      searxUrl = new URL(url);
      return makeRes({ payload: { results: [{ title: "Node", url: "https://nodejs.org", content: "ok" }] } });
    },
  });
  assert.equal(searxUrl.origin + searxUrl.pathname, "https://searx.example.org/search");
  assert.equal(searxUrl.searchParams.get("format"), "json");
  assert.equal(searxUrl.searchParams.get("q"), "node release site:nodejs.org -site:spam.test");
  assert.equal(searxUrl.searchParams.get("time_range"), "year");

  // 6. Brave
  let braveUrl;
  let braveHeaders;
  await brave("node release", 4, {
    braveApiKey: "BSA-live-token",
    filters: { includeDomains: ["nodejs.org"], excludeDomains: ["spam.test"], recency: "day" },
    fetchImpl: async (url, opts) => {
      braveUrl = new URL(url);
      braveHeaders = opts.headers;
      return makeRes({
        payload: { web: { results: [{ title: "Node", url: "https://nodejs.org", description: "ok" }] } },
      });
    },
  });
  assert.equal(braveUrl.origin + braveUrl.pathname, "https://api.search.brave.com/res/v1/web/search");
  assert.equal(braveUrl.searchParams.get("q"), "node release site:nodejs.org -site:spam.test");
  assert.equal(braveUrl.searchParams.get("count"), "4");
  assert.equal(braveUrl.searchParams.get("freshness"), "pd");
  assert.equal(braveUrl.href.includes("BSA-live-token"), false, "Brave API key must never appear in the URL");
  assert.equal(braveHeaders["X-Subscription-Token"], "BSA-live-token");
});

test("v1.3.0 new vendors: DuckDuckGo URL decoding, HTML parsing, ads filtering, and HTTP 202 rate-limit", async () => {
  const target = "https://example.com/docs?a=1&b=2";
  assert.equal(
    decodeDdgUrl(`//duckduckgo.com/l/?kh=-1&amp;uddg=${encodeURIComponent(target)}&amp;rut=abc`),
    target,
  );
  assert.equal(decodeDdgUrl("https://plain.example.com/page"), "https://plain.example.com/page");
  assert.equal(decodeDdgUrl(`//duckduckgo.com/l/?uddg=${encodeURIComponent("javascript:alert(1)")}`), null);
  assert.equal(decodeDdgUrl("//duckduckgo.com/l/?uddg=%E0%A4%A"), null);
  assert.equal(decodeDdgUrl("/relative/path"), null);
  assert.equal(decodeDdgUrl(""), null);

  const html = [
    `<div class="result result--ad"><a class="result__a" href="https://ad.example.com">Ad</a><a class="result__snippet">Buy</a></div>`,
    `<div class="result results_links results_links_deep web-result">`,
    `  <div class="links_main"><h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}">Docs &amp; Guide &#999999999;</a></h2></div>`,
    `  <a class="result__snippet">Fast <b>snippet</b> &amp; safe &#xD800;</a>`,
    `</div>`,
    `<div class="result"><a class="result__a" href='https://two.example.com'>Second</a><span class='result__snippet'>Two text</span></div>`,
    `<div class="result result--more"><a class="result__a" href="https://more.example.com">More</a></div>`,
  ].join("\n");

  const all = parseDuckDuckGoResults(html, 5);
  assert.equal(all.length, 2, "ad and result--more blocks must be excluded");
  assert.equal(all[0].url, target);
  assert.equal(all[0].title, "Docs & Guide &#999999999;");
  assert.equal(all[0].snippet, "Fast snippet & safe &#xD800;");
  assert.equal(all[1].url, "https://two.example.com");
  assert.equal(all[1].snippet, "Two text");
  assert.equal(parseDuckDuckGoResults(html, 1).length, 1);

  // HTTP 202 bot challenge cancels body and surfaces rate limited error
  let cancelled202 = false;
  await assert.rejects(
    () =>
      duckduckgo("q", 3, {
        fetchImpl: async () => ({
          ok: true,
          status: 202,
          headers: { get: () => "text/html" },
          body: { cancel: async () => { cancelled202 = true; } },
        }),
      }),
    /HTTP 202 \(rate limited\)/,
  );
  assert.equal(cancelled202, true);

  // Empty/changed HTML layout fails clearly
  await assert.rejects(
    () => duckduckgo("q", 3, { fetchImpl: async () => makeRes({ body: "<html></html>", contentType: "text/html" }) }),
    /no results \(page layout may have changed\)/,
  );
});

test("v1.3.0 new vendors: SearXNG and Brave parsers, config validation, and error handling", async () => {
  // SearXNG parser
  assert.deepEqual(parseSearxngResults({ results: "bad" }, 5), []);
  const sxItems = parseSearxngResults(
    {
      results: [
        null,
        { title: "", url: "" },
        { title: "One &amp; Only", url: "https://sx.test/1", content: "<b>desc</b>", publishedDate: "2026-01-10" },
        { title: "Two", url: "https://sx.test/2", content: "second" },
      ],
    },
    1,
  );
  assert.equal(sxItems.length, 1);
  assert.deepEqual(sxItems[0], {
    title: "One & Only",
    url: "https://sx.test/1",
    snippet: "desc",
    date: "2026-01-10",
  });

  await assert.rejects(() => searxng("q", 3, {}), /SEARXNG_URL is not configured/);
  await assert.rejects(() => searxng("q", 3, { searxngUrl: "not-a-url" }), /invalid SEARXNG_URL/);
  await assert.rejects(() => searxng("q", 3, { searxngUrl: "ftp://searx.test" }), /unsupported SEARXNG_URL protocol/);
  await assert.rejects(
    () => searxng("q", 3, { searxngUrl: "https://sx.test", fetchImpl: async () => makeRes({ body: "{bad" }) }),
    /invalid JSON from upstream/,
  );
  await assert.rejects(
    () => searxng("q", 3, { searxngUrl: "https://sx.test", fetchImpl: async () => makeRes({ payload: { results: [] } }) }),
    /no results/,
  );

  // Brave parser
  assert.deepEqual(parseBraveResults({ web: { results: null } }, 5), []);
  const brItems = parseBraveResults(
    {
      web: {
        results: [
          null,
          { title: "Brave &amp; Fast", url: "https://br.test/1", description: "<i>hello</i>", page_age: "2026-02-01" },
          { title: "Extra", url: "https://br.test/2", description: "", extra_snippets: ["from extra"], age: "2 days ago" },
        ],
      },
    },
    5,
  );
  assert.equal(brItems.length, 2);
  assert.deepEqual(brItems[0], {
    title: "Brave & Fast",
    url: "https://br.test/1",
    snippet: "hello",
    date: "2026-02-01",
  });
  assert.deepEqual(brItems[1], {
    title: "Extra",
    url: "https://br.test/2",
    snippet: "from extra",
    date: "2 days ago",
  });
  assert.equal(parseBraveResults({ web: { results: brItems } }, 1).length, 1);

  await assert.rejects(() => brave("q", 3, {}), /BRAVE_API_KEY is not configured/);
  await assert.rejects(
    () => brave("q", 3, { braveApiKey: "k", fetchImpl: async () => makeRes({ body: "not-json" }) }),
    /invalid JSON from upstream/,
  );
  await assert.rejects(
    () => brave("q", 3, { braveApiKey: "k", fetchImpl: async () => makeRes({ payload: { web: { results: [] } } }) }),
    /no results/,
  );

  // Bing runtime host validation guard
  await assert.rejects(() => bing("q", 3, { bingHost: "https://evil.test/x" }), /invalid WEBSEARCH_BING_HOST/);
});

test("v1.3.0 circuit breaker: threshold demotion, immediate 429 cooldown, half-open recovery, all-cooled fallback, and cancel safety", async () => {
  assert.equal(isRateLimitError(new Error("HTTP 429")), true);
  assert.equal(isRateLimitError(new Error("HTTP 202 (rate limited)")), true);
  assert.equal(isRateLimitError(new Error("Too Many Requests")), true);
  assert.equal(isRateLimitError(new Error("HTTP 500")), false);

  let clock = 10_000;
  const logs = [];
  const callOrder = [];
  let exaShouldFail = true;
  let tavilyShouldFail = false;

  const engine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 8 }),
    vendors: ["exa", "tavily", "bing"],
    cooldownMs: 30_000,
    failureThreshold: 2,
    now: () => clock,
    log: (m) => logs.push(m),
    registry: {
      exa: async () => {
        callOrder.push("exa");
        if (exaShouldFail) throw new Error("HTTP 503");
        return [{ title: "Exa OK", url: "https://exa.test", snippet: "ok" }];
      },
      tavily: async () => {
        callOrder.push("tavily");
        if (tavilyShouldFail) throw new Error("HTTP 429");
        return [{ title: "Tavily OK", url: "https://tav.test", snippet: "ok" }];
      },
      bing: async () => {
        callOrder.push("bing");
        return [{ title: "Bing OK", url: "https://bing.test", snippet: "ok" }];
      },
    },
  });

  // Failure #1 (< threshold 2): exa fails, tavily serves, exa is NOT yet cooling down
  const r1 = await engine.search("q1", 3);
  assert.equal(r1.vendor, "tavily");
  assert.equal(engine.stats().vendors.exa.failures, 1);
  assert.equal(engine.stats().vendors.exa.coolingDown, false);
  assert.equal(engine.stats().vendors.exa.trips, 0);

  // Failure #2 (reaches threshold 2): exa enters cooldown for 30_000ms
  clock += 1000;
  const r2 = await engine.search("q2", 3);
  assert.equal(r2.vendor, "tavily");
  assert.equal(engine.stats().vendors.exa.failures, 2);
  assert.equal(engine.stats().vendors.exa.coolingDown, true);
  assert.equal(engine.stats().vendors.exa.cooldownUntil, clock + 30_000);
  assert.equal(engine.stats().vendors.exa.cooldownRemainingMs, 30_000);
  assert.equal(engine.stats().vendors.exa.trips, 1);
  assert.equal(engine.stats().vendors.exa.lastError, "HTTP 503");
  assert.ok(logs.some((l) => /vendor exa entering cooldown for 30000ms/.test(l)));

  // Demotion: next search tries tavily FIRST without calling cooled-down exa
  callOrder.length = 0;
  clock += 5000;
  const r3 = await engine.search("q3", 3);
  assert.equal(r3.vendor, "tavily");
  assert.deepEqual(callOrder, ["tavily"]);
  assert.equal(engine.stats().vendors.exa.cooldownRemainingMs, 25_000);

  // Immediate cooldown on HTTP 429 even on the very first failure (failures=1 < threshold=2)
  callOrder.length = 0;
  tavilyShouldFail = true;
  const r4 = await engine.search("q4", 3);
  assert.equal(r4.vendor, "bing");
  assert.deepEqual(callOrder, ["tavily", "bing"]);
  assert.equal(engine.stats().vendors.tavily.failures, 1);
  assert.equal(engine.stats().vendors.tavily.coolingDown, true);
  assert.equal(engine.stats().vendors.tavily.trips, 1);
  assert.ok(logs.some((l) => /vendor tavily entering cooldown.*rate limit/.test(l)));

  // Half-open recovery: advance clock past exa's cooldownUntil (tavily still cooling down)
  clock += 26_000; // now = 42_000 > exa cooldownUntil (41_000), < tavily cooldownUntil (46_000)
  assert.equal(engine.stats().vendors.exa.coolingDown, false);
  assert.equal(engine.stats().vendors.tavily.coolingDown, true);
  callOrder.length = 0;
  exaShouldFail = false;
  const r5 = await engine.search("q5", 3);
  assert.equal(r5.vendor, "exa");
  assert.deepEqual(callOrder, ["exa"]);
  assert.equal(engine.stats().vendors.exa.failures, 0);
  assert.equal(engine.stats().vendors.exa.cooldownUntil, 0);
  assert.equal(engine.stats().vendors.exa.lastError, null);
  assert.ok(logs.some((l) => /vendor exa recovered from cooldown/.test(l)));

  // Half-open failure re-trips cooldown and increments trips
  clock += 5000; // now = 47_000 > tavily cooldownUntil (46_000) -> tavily is half-open
  exaShouldFail = true; // exa fails once (failures=1 < threshold=2), then half-open tavily fails with 429 again
  callOrder.length = 0;
  const r6 = await engine.search("q6", 3);
  assert.equal(r6.vendor, "bing");
  assert.deepEqual(callOrder, ["exa", "tavily", "bing"]);
  assert.equal(engine.stats().vendors.tavily.coolingDown, true);
  assert.equal(engine.stats().vendors.tavily.trips, 2);
  assert.equal(engine.stats().vendors.tavily.cooldownUntil, clock + 30_000);

  // All-cooled fallback: when EVERY vendor is actively cooled down, original order is still tried
  let allClock = 1000;
  const allOrder = [];
  const allCooledEngine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 4 }),
    vendors: ["exa", "tavily"],
    cooldownMs: 60_000,
    failureThreshold: 1,
    now: () => allClock,
    registry: {
      exa: async () => {
        allOrder.push("exa");
        throw new Error("HTTP 502");
      },
      tavily: async () => {
        allOrder.push("tavily");
        throw new Error("HTTP 503");
      },
    },
  });
  await allCooledEngine.search("first", 2);
  assert.equal(allCooledEngine.stats().vendors.exa.coolingDown, true);
  assert.equal(allCooledEngine.stats().vendors.tavily.coolingDown, true);
  allOrder.length = 0;
  allClock += 1000;
  const fallbackRes = await allCooledEngine.search("second", 2);
  assert.equal(fallbackRes.vendor, null);
  assert.deepEqual(allOrder, ["exa", "tavily"], "all-cooled ring must fall back to original vendor order");

  // CancelledError must never increment failures or trip the breaker
  const ac = new AbortController();
  const cancelEngine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 4 }),
    vendors: ["exa"],
    cooldownMs: 60_000,
    failureThreshold: 1,
    registry: {
      exa: async () => {
        ac.abort();
        throw new CancelledError();
      },
    },
  });
  await assert.rejects(() => cancelEngine.search("abort-me", 2, { signal: ac.signal }), (e) => isCancelled(e));
  assert.equal(cancelEngine.stats().vendors.exa.failures, 0);
  assert.equal(cancelEngine.stats().vendors.exa.trips, 0);
  assert.equal(cancelEngine.stats().vendors.exa.coolingDown, false);

  // cooldownMs: 0 disables the circuit breaker completely
  const disabledOrder = [];
  const disabledEngine = createSearchEngine({
    cache: createCache({ ttlMs: 0, maxEntries: 4 }),
    vendors: ["exa", "tavily"],
    cooldownMs: 0,
    failureThreshold: 1,
    registry: {
      exa: async () => {
        disabledOrder.push("exa");
        throw new Error("HTTP 429");
      },
      tavily: async () => {
        disabledOrder.push("tavily");
        return [{ title: "T", url: "https://t.test", snippet: "ok" }];
      },
    },
  });
  await disabledEngine.search("d1", 1);
  await disabledEngine.search("d2", 1);
  assert.deepEqual(disabledOrder, ["exa", "tavily", "exa", "tavily"]);
  assert.equal(disabledEngine.stats().vendors.exa.coolingDown, false);
  assert.equal(disabledEngine.stats().vendors.exa.trips, 0);
});

test("v1.3.0 superset cache reuse & filter-aware cache isolation", async () => {
  // Backward-compatible 2-arg cacheKey and deterministic cacheBaseKey
  assert.equal(cacheKey("Hello   World", 8), "hello world::8");
  assert.equal(
    cacheBaseKey("Node", { includeDomains: ["B.com", "a.com", "a.com"], recency: "week" }),
    cacheBaseKey("  node ", { includeDomains: ["a.com", "b.com"], recency: "week" }),
  );
  assert.notEqual(
    cacheBaseKey("node", { recency: "day" }),
    cacheBaseKey("node", { recency: "week" }),
  );

  let upstreamCalls = 0;
  const cache = createCache({ ttlMs: 60_000, maxEntries: 16 });
  const engine = createSearchEngine({
    cache,
    vendors: ["exa"],
    registry: {
      exa: async (q, count, ctx) => {
        upstreamCalls += 1;
        return Array.from({ length: count }, (_, i) => ({
          title: `${q}#${i + 1}`,
          url: `https://example.com/${i + 1}`,
          snippet: ctx.filters?.recency || "none",
        }));
      },
    },
  });

  // 1. Fetch 8 items -> upstream called once
  const r8 = await engine.search("typescript", 8);
  assert.equal(r8.cached, false);
  assert.equal(r8.items.length, 8);
  assert.equal(upstreamCalls, 1);

  // 2. Request 3 items -> superset cache hit, sliced to 3 items, 0 additional upstream calls
  const r3 = await engine.search("TypeScript", 3);
  assert.equal(r3.cached, true);
  assert.equal(r3.vendor, "exa");
  assert.equal(r3.items.length, 3);
  assert.deepEqual(
    r3.items.map((it) => it.title),
    ["typescript#1", "typescript#2", "typescript#3"],
  );
  assert.equal(upstreamCalls, 1, "superset cache hit must not call upstream");

  // 3. Request 10 items -> cache miss (10 > 8), calls upstream and refreshes cache
  const r10 = await engine.search("typescript", 10);
  assert.equal(r10.cached, false);
  assert.equal(r10.items.length, 10);
  assert.equal(upstreamCalls, 2);

  // 4. Subsequent request for 9 items -> hits refreshed 10-item cache
  const r9 = await engine.search("typescript", 9);
  assert.equal(r9.cached, true);
  assert.equal(r9.items.length, 9);
  assert.equal(upstreamCalls, 2);

  // 5. Different filters must NEVER collide with unfiltered or differently-filtered cache entries
  const filteredDay = await engine.search("typescript", 3, { filters: { recency: "day" } });
  assert.equal(filteredDay.cached, false);
  assert.equal(filteredDay.items[0].snippet, "day");
  assert.equal(upstreamCalls, 3);

  const filteredDomain = await engine.search("typescript", 3, {
    filters: { includeDomains: ["typescriptlang.org", "github.com"], recency: "day" },
  });
  assert.equal(filteredDomain.cached, false);
  assert.equal(upstreamCalls, 4);

  // Same domains in different order/case -> cache hit
  const filteredDomainReordered = await engine.search("typescript", 2, {
    filters: { includeDomains: ["GitHub.com", "typescriptlang.org"], recency: "day" },
  });
  assert.equal(filteredDomainReordered.cached, true);
  assert.equal(filteredDomainReordered.items.length, 2);
  assert.equal(upstreamCalls, 4);

  // 6. When upstream returns fewer items than requested (e.g. asked 8, got 4), requesting 6 still hits cache
  let sparseCalls = 0;
  const sparseEngine = createSearchEngine({
    cache: createCache({ ttlMs: 60_000, maxEntries: 8 }),
    vendors: ["exa"],
    registry: {
      exa: async () => {
        sparseCalls += 1;
        return [
          { title: "1", url: "https://e.test/1", snippet: "" },
          { title: "2", url: "https://e.test/2", snippet: "" },
          { title: "3", url: "https://e.test/3", snippet: "" },
          { title: "4", url: "https://e.test/4", snippet: "" },
        ];
      },
    },
  });
  const firstSparse = await sparseEngine.search("rare topic", 8);
  assert.equal(firstSparse.items.length, 4);
  const secondSparse = await sparseEngine.search("rare topic", 6);
  assert.equal(secondSparse.cached, true);
  assert.equal(secondSparse.items.length, 4);
  assert.equal(sparseCalls, 1);
});
