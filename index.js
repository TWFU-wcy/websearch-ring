#!/usr/bin/env node
// websearch-ring — MCP stdio server
//
// Multi-vendor web search with keyless-first rotation and automatic failover.
// Works in any MCP client (MiMo Desktop, Hermes, Claude Code, Cursor, ...).
//
// Env (all optional):
//   WEBSEARCH_VENDORS           comma list of exa,tavily,bing,duckduckgo,searxng,brave; default "exa,tavily,bing"
//   WEBSEARCH_TIMEOUT_MS        per-vendor timeout in ms, default 12000
//   WEBSEARCH_MAX_CHARS         result text cap in chars, default 12000
//   WEBSEARCH_TTL_MS            cache TTL in ms, default 1200000 (0 disables)
//   WEBSEARCH_CACHE_MAX         max cached queries (LRU-evicted), default 512
//   WEBSEARCH_MAX_INFLIGHT      max concurrent vendor requests (excess queue), default 16
//   WEBSEARCH_COOLDOWN_MS       per-vendor cooldown in ms after tripping breaker, default 60000 (0 disables)
//   WEBSEARCH_FAILURE_THRESHOLD consecutive failures before cooldown, default 2
//   WEBSEARCH_BING_HOST         Bing hostname, default "cn.bing.com"
//   WEBSEARCH_LANG              Accept-Language header, default "zh-CN,zh;q=0.9,en;q=0.8"
//   EXA_API_KEY                 optional; keyless public endpoint used when unset
//   TAVILY_API_KEY              optional; keyless access mode used when unset
//   SEARXNG_URL                 optional self-hosted SearXNG base URL (http/https)
//   BRAVE_API_KEY               optional Brave Search API key (sent via X-Subscription-Token)
//   WEBSEARCH_UA                User-Agent for HTML/HTTP vendors
//
// Numeric env values are validated strictly. A bad value is a configuration
// error that is surfaced to the caller verbatim — it never degrades into the
// misleading "All search vendors failed".
//
// Outbound requests carry no user identifiers.
//
// Importing this module has no side effects: the stdio server only starts when
// this file is executed directly (node index.js / the `websearch-ring` bin).
// Pure helpers are exported so they can be unit-tested without the network.

import readline from "node:readline";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------- logging

// stdout is the JSON-RPC channel — diagnostics must go to stderr only.
export const log = (...a) => {
  try {
    process.stderr.write(`[websearch-ring] ${a.join(" ")}\n`);
  } catch {
    /* ignore broken stderr pipe */
  }
};
const noop = () => {};

// Truncate without splitting a UTF-16 surrogate pair.
function sliceChars(s, n) {
  const str = String(s ?? "");
  if (str.length <= n) return str;
  if (n <= 0) return "";
  const code = str.charCodeAt(n - 1);
  if (code >= 0xd800 && code <= 0xdbff) return str.slice(0, n - 1);
  return str.slice(0, n);
}

const shorten = (s, n = 60) => {
  const t = String(s ?? "");
  return t.length > n ? `${sliceChars(t, n)}…` : t;
};

// ---------------------------------------------------------------- version

// package.json is the single source of truth for the version (no hardcoding).
export function readPackageVersion(metaUrl = import.meta.url) {
  try {
    const pkg = JSON.parse(readFileSync(new URL("./package.json", metaUrl), "utf8"));
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
  } catch (err) {
    log(`could not read package.json for the version (${err?.message || err}); falling back to 0.0.0`);
    return "0.0.0";
  }
}

export const VERSION = readPackageVersion();

// ---------------------------------------------------------------- config

export const VENDOR_NAMES = ["exa", "tavily", "bing", "duckduckgo", "searxng", "brave"];
export const DEFAULT_VENDORS = ["exa", "tavily", "bing"];
export const DEFAULT_BING_HOST = "cn.bing.com";
export const DEFAULT_LANG = "zh-CN,zh;q=0.9,en;q=0.8";
export const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidDomain(raw) {
  if (typeof raw !== "string") return false;
  const host = raw.trim().toLowerCase();
  if (!DOMAIN_RE.test(host)) return false;
  const tld = host.slice(host.lastIndexOf(".") + 1);
  return /[a-z]/.test(tld);
}

// min/max are inclusive; `def` is also the value used when the variable is
// unset, empty/whitespace-only, or invalid (invalid additionally records an
// error, so behaviour is deterministic in all three cases).
export const NUMERIC_SPECS = {
  WEBSEARCH_TIMEOUT_MS: { def: 12000, min: 1, max: 600000 },
  WEBSEARCH_MAX_CHARS: { def: 12000, min: 1, max: 10000000 },
  WEBSEARCH_TTL_MS: { def: 1200000, min: 0, max: 2592000000 },
  WEBSEARCH_CACHE_MAX: { def: 512, min: 1, max: 100000 },
  WEBSEARCH_MAX_INFLIGHT: { def: 16, min: 1, max: 256 },
  WEBSEARCH_COOLDOWN_MS: { def: 60000, min: 0, max: 3600000 },
  WEBSEARCH_FAILURE_THRESHOLD: { def: 2, min: 1, max: 20 },
};

export function parseIntegerVar(name, raw, spec) {
  const text = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!text) return { name, value: spec.def, source: "default", raw, error: null };
  if (!/^[+-]?\d+$/.test(text)) {
    return {
      name,
      value: spec.def,
      source: "invalid",
      raw,
      error: `${name}=${JSON.stringify(String(raw))} is not a valid number: expected an integer between ${spec.min} and ${spec.max} (received ${JSON.stringify(text)}).`,
    };
  }
  const rawValue = Number(text);
  const value = rawValue === 0 ? 0 : rawValue;
  if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) {
    return {
      name,
      value: spec.def,
      source: "invalid",
      raw,
      error: `${name}=${JSON.stringify(String(raw))} is out of range: expected an integer between ${spec.min} and ${spec.max}.`,
    };
  }
  return { name, value, source: "env", raw, error: null };
}

export function parseConfig(env = process.env) {
  const errors = [];
  const sources = {};
  const numbers = {};

  for (const [name, spec] of Object.entries(NUMERIC_SPECS)) {
    const parsed = parseIntegerVar(name, env[name], spec);
    numbers[name] = parsed.value;
    sources[name] = parsed.source;
    if (parsed.error) errors.push(parsed.error);
  }

  let vendors = DEFAULT_VENDORS.slice();
  sources.WEBSEARCH_VENDORS = "default";
  const rawVendors = env.WEBSEARCH_VENDORS;
  if (rawVendors !== undefined && rawVendors !== null && String(rawVendors).trim() !== "") {
    const requested = String(rawVendors)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const list = [...new Set(requested)];
    const unknown = list.filter((n) => !VENDOR_NAMES.includes(n));
    if (!list.length) {
      sources.WEBSEARCH_VENDORS = "invalid";
      errors.push(
        `WEBSEARCH_VENDORS=${JSON.stringify(String(rawVendors))} selects no vendor: expected a comma-separated list of ${VENDOR_NAMES.join(", ")}.`,
      );
    } else if (unknown.length) {
      sources.WEBSEARCH_VENDORS = "invalid";
      errors.push(
        `WEBSEARCH_VENDORS=${JSON.stringify(String(rawVendors))} contains unknown vendor(s) ${unknown.map((n) => JSON.stringify(n)).join(", ")}: valid names are ${VENDOR_NAMES.join(", ")}.`,
      );
    } else {
      sources.WEBSEARCH_VENDORS = "env";
    }
    const known = list.filter((n) => VENDOR_NAMES.includes(n));
    vendors = known.length ? known : DEFAULT_VENDORS.slice();
  }

  const parseHeaderString = (name, fallback = null) => {
    const raw = env[name];
    if (raw === undefined || raw === null) return { value: fallback, source: "default" };
    const trimmed = String(raw).trim();
    if (!trimmed) return { value: fallback, source: "default" };
    if (/[\r\n]/.test(trimmed)) {
      errors.push(`${name} contains newline characters (CR/LF), which are invalid in HTTP headers.`);
      return { value: fallback, source: "invalid" };
    }
    return { value: trimmed, source: "env" };
  };

  const parseOptionalHttpUrl = (name) => {
    const raw = env[name];
    if (raw === undefined || raw === null) return { value: null, source: "default" };
    const trimmed = String(raw).trim();
    if (!trimmed) return { value: null, source: "default" };
    if (/[\r\n]/.test(trimmed)) {
      errors.push(`${name} contains newline characters (CR/LF).`);
      return { value: null, source: "invalid" };
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      errors.push(`${name}=${JSON.stringify(String(raw))} is not a valid URL: expected an http:// or https:// URL.`);
      return { value: null, source: "invalid" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      errors.push(
        `${name}=${JSON.stringify(String(raw))} has unsupported protocol ${JSON.stringify(parsed.protocol)}: expected http: or https:.`,
      );
      return { value: null, source: "invalid" };
    }
    if (!parsed.hostname) {
      errors.push(`${name}=${JSON.stringify(String(raw))} is missing a hostname.`);
      return { value: null, source: "invalid" };
    }
    return { value: trimmed.replace(/\/+$/, ""), source: "env" };
  };

  const parseHostnameVar = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || raw === null) return { value: fallback, source: "default" };
    const trimmed = String(raw).trim().toLowerCase();
    if (!trimmed) return { value: fallback, source: "default" };
    if (!isValidDomain(trimmed)) {
      errors.push(
        `${name}=${JSON.stringify(String(raw))} is not a valid hostname: expected a bare domain like ${JSON.stringify(fallback)} without scheme, path, or whitespace.`,
      );
      return { value: fallback, source: "invalid" };
    }
    return { value: trimmed, source: "env" };
  };

  const uaParsed = parseHeaderString("WEBSEARCH_UA", DEFAULT_UA);
  const ua = uaParsed.value;
  sources.WEBSEARCH_UA = uaParsed.source;

  const bingHostParsed = parseHostnameVar("WEBSEARCH_BING_HOST", DEFAULT_BING_HOST);
  const bingHost = bingHostParsed.value;
  sources.WEBSEARCH_BING_HOST = bingHostParsed.source;

  const langParsed = parseHeaderString("WEBSEARCH_LANG", DEFAULT_LANG);
  const lang = langParsed.value;
  sources.WEBSEARCH_LANG = langParsed.source;

  const searxngParsed = parseOptionalHttpUrl("SEARXNG_URL");
  const searxngUrl = searxngParsed.value;
  sources.SEARXNG_URL = searxngParsed.source;

  const exaApiKey = parseHeaderString("EXA_API_KEY", null).value;
  const tavilyApiKey = parseHeaderString("TAVILY_API_KEY", null).value;
  const braveParsed = parseHeaderString("BRAVE_API_KEY", null);
  const braveApiKey = braveParsed.value;
  sources.BRAVE_API_KEY = braveParsed.source;

  return {
    vendors,
    timeoutMs: numbers.WEBSEARCH_TIMEOUT_MS,
    maxChars: numbers.WEBSEARCH_MAX_CHARS,
    ttlMs: numbers.WEBSEARCH_TTL_MS,
    cacheMax: numbers.WEBSEARCH_CACHE_MAX,
    maxInflight: numbers.WEBSEARCH_MAX_INFLIGHT,
    cooldownMs: numbers.WEBSEARCH_COOLDOWN_MS,
    failureThreshold: numbers.WEBSEARCH_FAILURE_THRESHOLD,
    bingHost,
    lang,
    searxngUrl,
    ua,
    exaApiKey,
    tavilyApiKey,
    braveApiKey,
    sources,
    errors,
    ok: errors.length === 0,
  };
}

// Caller-visible text for a bad configuration. Never swallowed by the vendor ring.
export function formatConfigError(config) {
  const lines = [
    "websearch-ring is misconfigured, so no search was performed. Fix the environment variable(s) below and restart the MCP server:",
  ];
  for (const e of config.errors) lines.push(`- ${e}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- html / text

export const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ",
  ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", hellip: "…", mdash: "—", ndash: "–",
  middot: "·", copy: "©", reg: "®", trade: "™", deg: "°", times: "×", divide: "÷",
};

// String.fromCodePoint throws RangeError for out-of-range/NaN code points, and
// lone surrogates are not valid text. Return null so callers keep the raw text:
// a bogus entity in one page must never fail the whole vendor.
export function codePointToString(cp) {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return null;
  if (cp >= 0xd800 && cp <= 0xdfff) return null;
  try {
    return String.fromCodePoint(cp);
  } catch {
    return null;
  }
}

const HTML_BLOCK_TAG_RE = /<\/?(?:p|div|br|li|ul|ol|tr|td|th|h[1-6]|blockquote|section|article|header|footer|pre)\b[^>]*>/gi;
const HTML_TAG_RE = /<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*?)?\/?>/g;

export function decodeEntities(s, { stripTags = true } = {}) {
  let out = String(s ?? "");
  if (stripTags) {
    out = out.replace(HTML_BLOCK_TAG_RE, " ").replace(HTML_TAG_RE, "");
  }
  return out
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => codePointToString(parseInt(hex, 16)) ?? m)
    .replace(/&#(\d+);/g, (m, dec) => codePointToString(Number(dec)) ?? m)
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

export function clampSnippet(s, n = 400, opts) {
  const clean = decodeEntities(s, opts);
  return clean.length > n ? `${sliceChars(clean, n)}…` : clean;
}

// ---------------------------------------------------------------- http

export const TIMEOUT_ERROR = "timeout";

// Hard cap on a single upstream response body. An abnormal or compromised
// upstream must not be able to exhaust memory (and it bounds the cost of the
// Bing parser below).
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

async function cancelBody(res) {
  try {
    await res?.body?.cancel?.();
  } catch {
    /* best-effort stream cleanup */
  }
}

export async function readBody(res, maxBytes = MAX_BODY_BYTES, { signal } = {}) {
  const rawLen = res.headers?.get?.("content-length");
  if (rawLen !== undefined && rawLen !== null && String(rawLen).trim() !== "") {
    const len = Number(rawLen);
    if (Number.isFinite(len) && len > maxBytes) {
      await cancelBody(res);
      throw new Error(`response body too large: content-length ${len} > ${maxBytes}`);
    }
  }
  try {
    // Prefer streaming reads for real fetch() Responses so oversized chunked
    // bodies are cut off incrementally without buffering everything in memory.
    const reader = res.body?.getReader?.();
    if (reader) {
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(noop);
            throw new Error(`response body too large: > ${maxBytes} bytes`);
          }
          chunks.push(value);
        }
      } catch (err) {
        await reader.cancel().catch(noop);
        throw err;
      }
      const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
      return buf.toString("utf8");
    }
    // Fallback for body-less test stubs that only implement text() / json().
    if (typeof res.text === "function") {
      const body = await res.text();
      if (Buffer.byteLength(body, "utf8") > maxBytes) {
        throw new Error(`response body too large: ${Buffer.byteLength(body, "utf8")} > ${maxBytes} bytes`);
      }
      if (body === "" && typeof res.json === "function") {
        try {
          const jsonText = JSON.stringify(await res.json());
          if (Buffer.byteLength(jsonText, "utf8") > maxBytes) {
            throw new Error(`response body too large: ${Buffer.byteLength(jsonText, "utf8")} > ${maxBytes} bytes`);
          }
          return jsonText;
        } catch (err) {
          if (/response body too large/.test(err?.message || "")) throw err;
          /* fall through */
        }
      }
      return body;
    }
    if (typeof res.json === "function") {
      const jsonText = JSON.stringify(await res.json());
      if (Buffer.byteLength(jsonText, "utf8") > maxBytes) {
        throw new Error(`response body too large: ${Buffer.byteLength(jsonText, "utf8")} > ${maxBytes} bytes`);
      }
      return jsonText;
    }
    return "";
  } catch (err) {
    if (signal?.aborted) throw new CancelledError();
    if (err?.name === "TimeoutError" || err?.name === "AbortError") throw new Error(TIMEOUT_ERROR);
    throw err;
  }
}

export class CancelledError extends Error {
  constructor(message = "request cancelled by client") {
    super(message);
    this.name = "CancelledError";
  }
}

export function isCancelled(err, signal) {
  return err instanceof CancelledError || err?.name === "CancelledError" || signal?.aborted === true;
}

// AbortSignal.timeout(NaN) throws RangeError synchronously; validate first so a
// bad value can never masquerade as an upstream failure.
export function buildRequestSignal(timeoutMs, external) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `invalid timeout ${JSON.stringify(timeoutMs)}: expected a positive integer number of milliseconds`,
    );
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  if (external.aborted) return external;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([timeout, external]);
  const merged = new AbortController();
  const onTimeout = () => {
    external.removeEventListener("abort", onExternal);
    merged.abort(timeout.reason);
  };
  const onExternal = () => {
    timeout.removeEventListener("abort", onTimeout);
    merged.abort(external.reason);
  };
  timeout.addEventListener("abort", onTimeout, { once: true });
  external.addEventListener("abort", onExternal, { once: true });
  return merged.signal;
}

export async function http(url, options = {}, ctx = {}) {
  const timeoutMs = ctx.timeoutMs ?? NUMERIC_SPECS.WEBSEARCH_TIMEOUT_MS.def;
  const external = ctx.signal;
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("no fetch implementation available (Node.js >= 18 required)");
  if (external?.aborted) throw new CancelledError();
  let signal;
  try {
    signal = buildRequestSignal(timeoutMs, external);
  } catch (err) {
    throw new Error(`refusing to send request: ${err.message}`);
  }
  try {
    return await fetchImpl(url, { ...options, signal });
  } catch (err) {
    // Client cancel first: it must never be reported as a vendor timeout.
    if (external?.aborted) throw new CancelledError();
    if (err?.name === "TimeoutError" || err?.name === "AbortError") throw new Error(TIMEOUT_ERROR);
    throw err;
  }
}

// ---------------------------------------------------------------- vendors

const RATE_LIMIT_RE =
  /rate limit|rate-limit|quota (?:exhausted|exceeded)|too many requests|usage limit|create your own .{0,18}api key|sign up for a free api key/i;

export function isRateLimitError(err) {
  const msg = String(err?.message || err || "");
  return /\b429\b/i.test(msg) || RATE_LIMIT_RE.test(msg);
}

const RECENCY_DAYS = { day: 1, week: 7, month: 30, year: 365 };
const BING_RECENCY = { day: 'ex1:"ez1"', week: 'ex1:"ez2"', month: 'ex1:"ez3"' };
const DDG_RECENCY = { day: "d", week: "w", month: "m", year: "y" };
const BRAVE_RECENCY = { day: "pd", week: "pw", month: "pm", year: "py" };

export function applyDomainFiltersToQuery(query, filters) {
  const base = String(query ?? "");
  if (!filters || typeof filters !== "object") return base;
  const parts = [base];
  const inc = Array.isArray(filters.includeDomains)
    ? filters.includeDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
    : [];
  const exc = Array.isArray(filters.excludeDomains)
    ? filters.excludeDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
    : [];
  if (inc.length === 1) {
    parts.push(`site:${inc[0]}`);
  } else if (inc.length > 1) {
    parts.push(`(${inc.map((d) => `site:${d}`).join(" OR ")})`);
  }
  for (const d of exc) {
    parts.push(`-site:${d}`);
  }
  return parts.join(" ");
}

const firstContentText = (parsed) => {
  const t = parsed?.result?.content?.[0]?.text;
  return typeof t === "string" && t.trim() ? t : null;
};

// Accepts both the SSE ("data: {...}") and the plain-JSON shapes an MCP
// endpoint may answer with, and reports *why* no text was found.
export function extractExaText(body) {
  const raw = String(body ?? "");
  const trimmed = raw.trim();
  if (!trimmed) return { text: null, format: "empty", detail: "response body is empty" };

  const inspectParsed = (parsed, format) => {
    const rpc = parsed?.error?.message;
    if (rpc) return { text: null, format, detail: `upstream JSON-RPC error: ${rpc}` };
    const text = firstContentText(parsed);
    if (parsed?.result?.isError === true) {
      return { text: null, format, detail: `upstream tool error: ${shorten(text || "unknown error", 160)}` };
    }
    if (text) return { text, format };
    return null;
  };

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return { text: null, format: "json", detail: `body starts like JSON but does not parse: ${err.message}` };
    }
    return (
      inspectParsed(parsed, "json") || {
        text: null,
        format: "json",
        detail: "JSON body has no result.content[0].text",
      }
    );
  }

  let lastError = null;
  for (const line of trimmed.split(/\r?\n/)) {
    const frame = /^data:\s?(.*)$/.exec(line.trim());
    if (!frame) continue;
    const payload = frame[1].trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      const outcome = inspectParsed(parsed, "sse");
      if (!outcome) continue;
      if (outcome.text) return outcome;
      lastError = outcome;
    } catch {
      /* not a JSON frame; keep scanning */
    }
  }
  if (lastError) return lastError;
  return { text: null, format: "sse", detail: "no SSE data frame contained result.content[0].text" };
}

export function parseExaItems(text, count) {
  const items = [];
  for (const block of String(text).split(/\r?\n-{3,}\r?\n/)) {
    const url_ = /^URL:\s*(.+)$/m.exec(block);
    if (!url_) continue;
    const title = /^Title:\s*(.+)$/m.exec(block);
    const published = /^Published(?:\s+Date)?:\s*(.+)$/m.exec(block);
    const body_ = block
      .replace(/^(Title|URL|Published(?:\s+Date)?|Author):.*$/gm, "")
      .replace(/^(Highlights|Text):\s*$/gm, "")
      .trim();
    const worth = (v) => (v && v.trim().toUpperCase() !== "N/A" ? v.trim() : null);
    // Exa often reports Title: N/A; fall back to the first real line of the body.
    const fallbackTitle = body_
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, "").replace(/^\.\.\.$/, "").trim())
      .find(Boolean);
    items.push({
      title: decodeEntities(worth(title?.[1]) || fallbackTitle || url_[1], { stripTags: false }),
      url: url_[1].trim(),
      snippet: clampSnippet(body_, 400, { stripTags: false }),
      date: worth(published?.[1]) ?? undefined,
    });
    if (Number.isInteger(count) && count > 0 && items.length >= count) break;
  }
  return items;
}

export async function exa(query, count, ctx = {}) {
  // Send the API key in the `x-api-key` header only (never in the URL query
  // string) so credentials cannot leak into upstream, proxy, or CDN access logs.
  const url = "https://mcp.exa.ai/mcp";
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (ctx.exaApiKey) headers["x-api-key"] = ctx.exaApiKey;
  const exaArgs = { query, type: "auto", numResults: count, livecrawl: "fallback" };
  if (ctx.filters?.includeDomains?.length) exaArgs.includeDomains = ctx.filters.includeDomains;
  if (ctx.filters?.excludeDomains?.length) exaArgs.excludeDomains = ctx.filters.excludeDomains;
  if (ctx.filters?.recency && RECENCY_DAYS[ctx.filters.recency]) {
    const nowFn = typeof ctx.now === "function" ? ctx.now : Date.now;
    exaArgs.startPublishedDate = new Date(nowFn() - RECENCY_DAYS[ctx.filters.recency] * 86_400_000).toISOString();
  }
  const res = await http(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: exaArgs,
        },
      }),
    },
    ctx,
  );
  if (!res.ok) {
    await cancelBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  const body = await readBody(res, MAX_BODY_BYTES, { signal: ctx.signal });
  const { text, format, detail } = extractExaText(body);
  const contentType = res.headers?.get?.("content-type") || "unknown";
  if (!text) {
    throw new Error(
      `no usable text in response (${format}${detail ? `: ${detail}` : ""}; content-type: ${contentType}; first bytes: ${JSON.stringify(shorten(body.replace(/\s+/g, " "), 160))})`,
    );
  }

  const items = parseExaItems(text, count);
  if (items.length) return items;

  // Exa reports throttling and other refusals as a 200 with a prose body, so
  // surface those as failures and let the ring move on to the next vendor.
  if (RATE_LIMIT_RE.test(text)) throw new Error("rate limited");
  return [{ title: "Exa result", url: "", snippet: clampSnippet(text, 1200, { stripTags: false }) }];
}

export function parseTavilyResults(data, count) {
  const rawResults = Array.isArray(data?.results) ? data.results : [];
  const items = rawResults
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      title: decodeEntities(r.title || r.url || ""),
      url: typeof r.url === "string" ? r.url : "",
      snippet: clampSnippet(r.content || ""),
      score: typeof r.score === "number" && Number.isFinite(r.score) ? Number(r.score.toFixed(3)) : undefined,
    }));
  return Number.isInteger(count) && count > 0 ? items.slice(0, count) : items;
}

export async function tavily(query, count, ctx = {}) {
  const headers = { "Content-Type": "application/json" };
  if (ctx.tavilyApiKey) headers.Authorization = `Bearer ${ctx.tavilyApiKey}`;
  else headers["X-Tavily-Access-Mode"] = "keyless";
  const payload = { query, max_results: count };
  if (ctx.filters?.includeDomains?.length) payload.include_domains = ctx.filters.includeDomains;
  if (ctx.filters?.excludeDomains?.length) payload.exclude_domains = ctx.filters.excludeDomains;
  if (ctx.filters?.recency) payload.time_range = ctx.filters.recency;
  const res = await http(
    "https://api.tavily.com/search",
    { method: "POST", headers, body: JSON.stringify(payload) },
    ctx,
  );
  if (!res.ok) {
    await cancelBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  let data;
  try {
    data = JSON.parse(await readBody(res, MAX_BODY_BYTES, { signal: ctx.signal }));
  } catch (err) {
    if (isCancelled(err, ctx.signal) || err?.message === TIMEOUT_ERROR) throw err;
    throw new Error(`invalid JSON from upstream: ${err.message}`);
  }
  const items = parseTavilyResults(data, count);
  if (!items.length) throw new Error("no results");
  return items;
}

// Bing wraps some result links in a redirect; recover the real target.
export function decodeBingUrl(href) {
  if (!href) return null;
  // Unescape HTML attribute ampersands before parsing query params so
  // `...&amp;u=a1...` and normal multi-param URLs both decode cleanly.
  const cleanHref = String(href)
    .replace(/&(?:amp|#0*38|#x0*26);/gi, "&")
    .trim();
  const m = /[?&]u=a1([^&]+)/.exec(cleanHref);
  if (m) {
    try {
      let b64 = decodeURIComponent(m[1]).replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch {
      /* fall through to the raw href */
    }
  }
  return /^https?:\/\//i.test(cleanHref) ? cleanHref : null;
}

// Extract balanced <li class="...b_algo...">...</li> blocks so multi-class
// result items and nested sitelink <ul><li> lists do not break parsing.
function extractBingBlocks(html) {
  const src = String(html ?? "");
  const blocks = [];
  const startRe = /<li\b[^>]*\bclass=["'][^"']*\bb_algo\b[^"']*["'][^>]*>/gi;
  const liTagRe = /<\/?li\b[^>]*>/gi;
  let match;
  while ((match = startRe.exec(src)) !== null) {
    const start = match.index;
    liTagRe.lastIndex = startRe.lastIndex;
    let depth = 1;
    let end = src.length;
    let tag;
    while ((tag = liTagRe.exec(src)) !== null) {
      if (tag[0].startsWith("</")) depth -= 1;
      else depth += 1;
      if (depth === 0) {
        end = liTagRe.lastIndex;
        break;
      }
    }
    blocks.push(src.slice(start, end));
    startRe.lastIndex = end;
  }
  return blocks;
}

export function parseBingResults(html, count) {
  const items = [];
  for (const block of extractBingBlocks(html)) {
    const link = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!link) continue;
    const url_ = decodeBingUrl(link[1]);
    if (!url_) continue;
    const snippet = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    items.push({
      title: decodeEntities(link[2]),
      url: url_,
      snippet: clampSnippet(snippet?.[1] || ""),
    });
    if (items.length >= count) break;
  }
  return items;
}

export async function bing(query, count, ctx = {}) {
  const host = ctx.bingHost ? String(ctx.bingHost).trim().toLowerCase() : DEFAULT_BING_HOST;
  if (!isValidDomain(host)) {
    throw new Error(`invalid WEBSEARCH_BING_HOST: ${host}`);
  }
  const q = applyDomainFiltersToQuery(query, ctx.filters);
  const freshness = ctx.filters?.recency ? BING_RECENCY[ctx.filters.recency] : null;
  const url = `https://${host}/search?q=${encodeURIComponent(q)}${freshness ? `&filters=${encodeURIComponent(freshness)}` : ""}`;
  const res = await http(
    url,
    { headers: { "User-Agent": ctx.ua || DEFAULT_UA, "Accept-Language": ctx.lang || DEFAULT_LANG } },
    ctx,
  );
  if (!res.ok) {
    await cancelBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  const html = await readBody(res, MAX_BODY_BYTES, { signal: ctx.signal });
  const items = parseBingResults(html, count);
  if (!items.length) throw new Error("no results (page layout may have changed)");
  return items;
}

// DuckDuckGo HTML redirects result links through `//duckduckgo.com/l/?uddg=...`.
export function decodeDdgUrl(href) {
  if (!href) return null;
  const cleanHref = String(href)
    .replace(/&(?:amp|#0*38|#x0*26);/gi, "&")
    .trim();
  if (!cleanHref) return null;
  const m = /[?&]uddg=([^&]+)/i.exec(cleanHref);
  if (m) {
    try {
      const decoded = decodeURIComponent(m[1]);
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch {
      /* malformed percent-encoding */
    }
    return null;
  }
  return /^https?:\/\//i.test(cleanHref) ? cleanHref : null;
}

function getHtmlAttr(attrs, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2] ?? "") : null;
}

function hasHtmlClass(attrs, className) {
  const cls = getHtmlAttr(attrs, "class");
  return cls ? cls.split(/\s+/).includes(className) : false;
}

function extractDdgBlocks(html) {
  const src = String(html ?? "");
  const blocks = [];
  const startRe = /<div\b([^>]*)>/gi;
  const divTagRe = /<\/?div\b[^>]*>/gi;
  let match;
  while ((match = startRe.exec(src)) !== null) {
    const cls = getHtmlAttr(match[1], "class");
    if (!cls) continue;
    const tokens = cls.split(/\s+/);
    if (!tokens.includes("result") || tokens.includes("result--ad") || tokens.includes("result--more")) {
      continue;
    }
    const start = match.index;
    divTagRe.lastIndex = startRe.lastIndex;
    let depth = 1;
    let end = src.length;
    let tag;
    while ((tag = divTagRe.exec(src)) !== null) {
      if (tag[0].startsWith("</")) depth -= 1;
      else depth += 1;
      if (depth === 0) {
        end = divTagRe.lastIndex;
        break;
      }
    }
    blocks.push(src.slice(start, end));
    startRe.lastIndex = end;
  }
  return blocks;
}

export function parseDuckDuckGoResults(html, count) {
  const items = [];
  for (const block of extractDdgBlocks(html)) {
    let linkHref = null;
    let linkTitle = "";
    const anchorRe =
      /<a\b([^>]*\bclass\s*=\s*(?:"[^"]*\bresult__a\b[^"]*"|'[^']*\bresult__a\b[^']*')[^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = anchorRe.exec(block)) !== null) {
      if (hasHtmlClass(m[1], "result__a")) {
        linkHref = getHtmlAttr(m[1], "href");
        linkTitle = m[2];
        break;
      }
    }
    if (!linkHref) continue;
    const url_ = decodeDdgUrl(linkHref);
    if (!url_) continue;

    let snippetHtml = "";
    const snippetRe =
      /<(a|div|span|p)\b([^>]*\bclass\s*=\s*(?:"[^"]*\bresult__snippet\b[^"]*"|'[^']*\bresult__snippet\b[^']*')[^>]*)>([\s\S]*?)<\/\1>/gi;
    while ((m = snippetRe.exec(block)) !== null) {
      if (hasHtmlClass(m[2], "result__snippet")) {
        snippetHtml = m[3];
        break;
      }
    }
    items.push({
      title: decodeEntities(linkTitle) || url_,
      url: url_,
      snippet: clampSnippet(snippetHtml),
    });
    if (Number.isInteger(count) && count > 0 && items.length >= count) break;
  }
  return items;
}

export async function duckduckgo(query, count, ctx = {}) {
  const q = applyDomainFiltersToQuery(query, ctx.filters);
  const params = new URLSearchParams({ q });
  const df = ctx.filters?.recency ? DDG_RECENCY[ctx.filters.recency] : null;
  if (df) params.set("df", df);
  const res = await http(
    `https://html.duckduckgo.com/html/?${params.toString()}`,
    { headers: { "User-Agent": ctx.ua || DEFAULT_UA, "Accept-Language": ctx.lang || DEFAULT_LANG } },
    ctx,
  );
  if (!res.ok) {
    await cancelBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  if (res.status === 202) {
    await cancelBody(res);
    throw new Error("HTTP 202 (rate limited)");
  }
  const html = await readBody(res, MAX_BODY_BYTES, { signal: ctx.signal });
  const items = parseDuckDuckGoResults(html, count);
  if (!items.length) throw new Error("no results (page layout may have changed)");
  return items;
}

export function parseSearxngResults(data, count) {
  const rawResults = Array.isArray(data?.results) ? data.results : [];
  const items = rawResults
    .filter((r) => r && typeof r === "object")
    .map((r) => {
      const url = typeof r.url === "string" ? r.url.trim() : "";
      const title = decodeEntities(r.title || url || "");
      if (!title && !url) return null;
      const date = typeof r.publishedDate === "string" && r.publishedDate.trim() ? r.publishedDate.trim() : undefined;
      return {
        title,
        url,
        snippet: clampSnippet(r.content || ""),
        ...(date ? { date } : {}),
      };
    })
    .filter(Boolean);
  return Number.isInteger(count) && count > 0 ? items.slice(0, count) : items;
}

export async function searxng(query, count, ctx = {}) {
  const base = typeof ctx.searxngUrl === "string" ? ctx.searxngUrl.trim().replace(/\/+$/, "") : "";
  if (!base) throw new Error("SEARXNG_URL is not configured");
  let parsedBase;
  try {
    parsedBase = new URL(base);
  } catch {
    throw new Error(`invalid SEARXNG_URL: ${base}`);
  }
  if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
    throw new Error(`unsupported SEARXNG_URL protocol: ${parsedBase.protocol}`);
  }
  const q = applyDomainFiltersToQuery(query, ctx.filters);
  const params = new URLSearchParams({ format: "json", q });
  if (ctx.filters?.recency) params.set("time_range", ctx.filters.recency);
  const res = await http(
    `${base}/search?${params.toString()}`,
    {
      headers: {
        Accept: "application/json",
        "User-Agent": ctx.ua || DEFAULT_UA,
        "Accept-Language": ctx.lang || DEFAULT_LANG,
      },
    },
    ctx,
  );
  if (!res.ok) {
    await cancelBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  let data;
  try {
    data = JSON.parse(await readBody(res, MAX_BODY_BYTES, { signal: ctx.signal }));
  } catch (err) {
    if (isCancelled(err, ctx.signal) || err?.message === TIMEOUT_ERROR) throw err;
    throw new Error(`invalid JSON from upstream: ${err.message}`);
  }
  const items = parseSearxngResults(data, count);
  if (!items.length) throw new Error("no results");
  return items;
}

export function parseBraveResults(data, count) {
  const rawResults = Array.isArray(data?.web?.results) ? data.web.results : [];
  const items = rawResults
    .filter((r) => r && typeof r === "object")
    .map((r) => {
      const url = typeof r.url === "string" ? r.url.trim() : "";
      const title = decodeEntities(r.title || url || "");
      if (!title && !url) return null;
      const date =
        (typeof r.page_age === "string" && r.page_age.trim()) ||
        (typeof r.age === "string" && r.age.trim()) ||
        undefined;
      const desc =
        typeof r.description === "string" && r.description.trim()
          ? r.description
          : Array.isArray(r.extra_snippets) && typeof r.extra_snippets[0] === "string"
            ? r.extra_snippets[0]
            : "";
      return {
        title,
        url,
        snippet: clampSnippet(desc),
        ...(date ? { date } : {}),
      };
    })
    .filter(Boolean);
  return Number.isInteger(count) && count > 0 ? items.slice(0, count) : items;
}

export async function brave(query, count, ctx = {}) {
  if (!ctx.braveApiKey) throw new Error("BRAVE_API_KEY is not configured");
  const q = applyDomainFiltersToQuery(query, ctx.filters);
  const params = new URLSearchParams({ q, count: String(count) });
  const freshness = ctx.filters?.recency ? BRAVE_RECENCY[ctx.filters.recency] : null;
  if (freshness) params.set("freshness", freshness);
  // Send the API key in X-Subscription-Token header only (never in the URL).
  const res = await http(
    `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
    {
      headers: {
        Accept: "application/json",
        "X-Subscription-Token": ctx.braveApiKey,
      },
    },
    ctx,
  );
  if (!res.ok) {
    await cancelBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  let data;
  try {
    data = JSON.parse(await readBody(res, MAX_BODY_BYTES, { signal: ctx.signal }));
  } catch (err) {
    if (isCancelled(err, ctx.signal) || err?.message === TIMEOUT_ERROR) throw err;
    throw new Error(`invalid JSON from upstream: ${err.message}`);
  }
  const items = parseBraveResults(data, count);
  if (!items.length) throw new Error("no results");
  return items;
}

export const REGISTRY = { exa, tavily, bing, duckduckgo, searxng, brave };

// ---------------------------------------------------------------- cache

// Bounded TTL + LRU cache. Insertion order doubles as recency order, so the
// oldest entry is evicted when maxEntries is exceeded. Expired entries are
// dropped on access and by sweep() (which the server also runs on an unref'd
// timer), so entries for queries nobody asks about again cannot pile up.
export function createCache({ ttlMs = 0, maxEntries = 512, now = Date.now, log: logger = noop } = {}) {
  const entries = new Map();
  const counters = { hits: 0, misses: 0, expired: 0, evictions: 0, swept: 0 };
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 0;
  const enabled = Number.isInteger(ttlMs) && ttlMs > 0 && cap > 0;

  function get(key, accept) {
    if (!enabled) return null;
    const hit = entries.get(key);
    if (!hit) {
      counters.misses += 1;
      return null;
    }
    if (now() > hit.expiresAt) {
      entries.delete(key);
      counters.expired += 1;
      counters.misses += 1;
      return null;
    }
    if (typeof accept === "function" && !accept(hit.value)) {
      counters.misses += 1;
      return null;
    }
    // refresh recency (Map preserves insertion order)
    entries.delete(key);
    entries.set(key, hit);
    counters.hits += 1;
    return hit.value;
  }

  function peek(key) {
    if (!enabled) return null;
    const hit = entries.get(key);
    if (!hit) return null;
    if (now() > hit.expiresAt) {
      entries.delete(key);
      counters.expired += 1;
      return null;
    }
    return hit.value;
  }

  function sweep() {
    if (!enabled) return 0;
    const t = now();
    let removed = 0;
    for (const [key, hit] of entries) {
      if (t > hit.expiresAt) {
        entries.delete(key);
        removed += 1;
      }
    }
    counters.swept += removed;
    return removed;
  }

  function set(key, value) {
    if (!enabled) return;
    if (entries.has(key)) entries.delete(key);
    else if (entries.size >= cap) sweep();
    entries.set(key, { value, expiresAt: now() + ttlMs });
    while (entries.size > cap) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
      counters.evictions += 1;
      logger(`cache full — evicted least-recently-used query (size ${entries.size}/${cap})`);
    }
  }

  function has(key) {
    if (!enabled) return false;
    const hit = entries.get(key);
    if (!hit) return false;
    if (now() > hit.expiresAt) {
      entries.delete(key);
      counters.expired += 1;
      return false;
    }
    return true;
  }

  const stats = () => ({ size: entries.size, max: cap, ttlMs, enabled, ...counters });

  return { get, peek, set, sweep, stats, has, clear: () => entries.clear() };
}

// ---------------------------------------------------------------- engine

function serializeFilters(filters) {
  if (!filters || typeof filters !== "object") return "";
  const parts = [];
  if (Array.isArray(filters.includeDomains) && filters.includeDomains.length) {
    const inc = [...new Set(filters.includeDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))].sort();
    if (inc.length) parts.push(`in=${inc.join(",")}`);
  }
  if (Array.isArray(filters.excludeDomains) && filters.excludeDomains.length) {
    const exc = [...new Set(filters.excludeDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))].sort();
    if (exc.length) parts.push(`ex=${exc.join(",")}`);
  }
  if (typeof filters.recency === "string" && filters.recency.trim()) {
    parts.push(`r=${filters.recency.trim().toLowerCase()}`);
  }
  return parts.join("|");
}

export function cacheBaseKey(query, filters) {
  const normQuery = String(query).trim().toLowerCase().replace(/\s+/g, " ");
  const filterSig = serializeFilters(filters);
  return filterSig ? `${normQuery}::${filterSig}` : normQuery;
}

export function cacheKey(query, count, filters) {
  return `${cacheBaseKey(query, filters)}::${count}`;
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new CancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new CancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

// FIFO semaphore: bounds how many distinct queries hit the vendors at once.
// Excess callers queue instead of being rejected, so functionality is kept.
export function createSemaphore(max) {
  let active = 0;
  const queue = [];
  const tryNext = () => {
    while (active < max && queue.length) {
      const waiter = queue.shift();
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      active += 1;
      waiter.resolve();
    }
  };
  return {
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(new CancelledError());
      if (active < max) {
        active += 1;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, signal, onAbort: null };
        if (signal) {
          waiter.onAbort = () => {
            const idx = queue.indexOf(waiter);
            if (idx >= 0) queue.splice(idx, 1);
            reject(new CancelledError());
          };
          signal.addEventListener("abort", waiter.onAbort, { once: true });
        }
        queue.push(waiter);
      });
    },
    release() {
      active = Math.max(0, active - 1);
      tryNext();
    },
    get active() {
      return active;
    },
    get queued() {
      return queue.length;
    },
  };
}

export function createSearchEngine({
  vendors = DEFAULT_VENDORS,
  registry = REGISTRY,
  cache = createCache({ ttlMs: 0, maxEntries: 1 }),
  timeoutMs = NUMERIC_SPECS.WEBSEARCH_TIMEOUT_MS.def,
  exaApiKey = null,
  tavilyApiKey = null,
  braveApiKey = null,
  searxngUrl = null,
  bingHost = DEFAULT_BING_HOST,
  lang = DEFAULT_LANG,
  ua = DEFAULT_UA,
  fetchImpl,
  maxInflight = NUMERIC_SPECS.WEBSEARCH_MAX_INFLIGHT.def,
  cooldownMs = NUMERIC_SPECS.WEBSEARCH_COOLDOWN_MS.def,
  failureThreshold = NUMERIC_SPECS.WEBSEARCH_FAILURE_THRESHOLD.def,
  now = Date.now,
  log: logger = noop,
} = {}) {
  const inflight = new Map();
  const sem = createSemaphore(maxInflight);
  const vendorCtx = { timeoutMs, exaApiKey, tavilyApiKey, braveApiKey, searxngUrl, bingHost, lang, ua, fetchImpl, now };

  // Per-vendor circuit breaker state.
  const vendorHealth = new Map();
  const getVendorState = (name) => {
    let s = vendorHealth.get(name);
    if (!s) {
      s = { failures: 0, cooldownUntil: 0, trips: 0, lastError: null };
      vendorHealth.set(name, s);
    }
    return s;
  };
  for (const name of vendors) getVendorState(name);

  function orderedVendors() {
    if (cooldownMs <= 0) return vendors;
    const t = now();
    const ready = [];
    const cooled = [];
    for (const name of vendors) {
      const s = getVendorState(name);
      if (s.cooldownUntil > t) cooled.push(name);
      else ready.push(name);
    }
    return ready.length ? [...ready, ...cooled] : vendors;
  }

  function recordSuccess(name) {
    const s = getVendorState(name);
    const hadCooldown = s.cooldownUntil > 0;
    s.failures = 0;
    s.cooldownUntil = 0;
    s.lastError = null;
    if (hadCooldown) {
      logger(`vendor ${name} recovered from cooldown`);
    }
  }

  function recordFailure(name, err) {
    const s = getVendorState(name);
    const msg = String(err?.message || err || "unknown error");
    s.failures += 1;
    s.lastError = msg;
    const rateLimited = isRateLimitError(err);
    if (cooldownMs > 0 && (s.failures >= failureThreshold || rateLimited)) {
      s.cooldownUntil = now() + cooldownMs;
      s.trips += 1;
      const reason = rateLimited ? `rate limit (${msg})` : `${s.failures} consecutive failures (${msg})`;
      logger(`vendor ${name} entering cooldown for ${cooldownMs}ms after ${reason}`);
    }
  }

  function vendorHealthSnapshot() {
    const t = now();
    const out = {};
    for (const name of vendors) {
      const s = getVendorState(name);
      const coolingDown = cooldownMs > 0 && s.cooldownUntil > t;
      out[name] = {
        failures: s.failures,
        cooldownUntil: s.cooldownUntil,
        coolingDown,
        cooldownRemainingMs: coolingDown ? s.cooldownUntil - t : 0,
        trips: s.trips,
        lastError: s.lastError,
      };
    }
    return out;
  }

  async function runSearch(query, count, signal, filters = null) {
    if (signal?.aborted) throw new CancelledError();
    if (sem.active >= maxInflight) {
      logger(
        `concurrency limit reached (${maxInflight} in flight, ${sem.queued + 1} queued) — queueing "${shorten(query)}"`,
      );
    }
    await sem.acquire(signal);
    try {
      const baseKey = cacheBaseKey(query, filters);
      const attempts = [];
      for (const name of orderedVendors()) {
        const vendor = registry[name];
        if (typeof vendor !== "function") {
          logger(`unknown vendor in WEBSEARCH_VENDORS: ${name}`);
          attempts.push(`${name}: unknown vendor`);
          continue;
        }
        if (signal?.aborted) throw new CancelledError();
        try {
          const ctx = filters ? { ...vendorCtx, signal, filters } : { ...vendorCtx, signal };
          const items = await vendor(query, count, ctx);
          if (signal?.aborted) throw new CancelledError();
          recordSuccess(name);
          const existing = typeof cache.peek === "function" ? cache.peek(baseKey) : null;
          const shouldCache =
            !existing ||
            items.length >= (existing.items?.length ?? 0) ||
            count >= (existing.requestedCount ?? 0);
          if (shouldCache) {
            cache.set(baseKey, { vendor: name, items, requestedCount: count });
          }
          const sliced = Number.isInteger(count) && count > 0 ? items.slice(0, count) : items;
          logger(`vendor ${name} served "${shorten(query)}" (${sliced.length} results)`);
          return { vendor: name, items: sliced, cached: false, attempts, key: baseKey };
        } catch (err) {
          // A cancelled request must not fall through to the next vendor or trip cooldown.
          if (isCancelled(err, signal)) throw new CancelledError();
          recordFailure(name, err);
          attempts.push(`${name}: ${err.message}`);
          logger(`vendor ${name} failed (${err.message}), trying next`);
        }
      }
      return { vendor: null, items: [], cached: false, attempts, key: baseKey };
    } finally {
      sem.release();
    }
  }

  async function search(query, count, { signal, filters = null, _retried = false } = {}) {
    if (signal?.aborted) throw new CancelledError();
    const baseKey = cacheBaseKey(query, filters);
    const reqKey = cacheKey(query, count, filters);

    const canSatisfy = (entry) =>
      entry &&
      Array.isArray(entry.items) &&
      (entry.items.length >= count || (Number.isInteger(entry.requestedCount) && entry.requestedCount >= count));
    const rawCached = cache.get(baseKey, canSatisfy);
    const cached = canSatisfy(rawCached) ? rawCached : null;
    if (cached) {
      const { size, max, hits, evictions } = cache.stats();
      logger(`cache hit for "${shorten(query)}" (entries ${size}/${max}, hits ${hits}, evictions ${evictions})`);
      // render() reads result.attempts.length unconditionally; a cache hit never
      // ran the vendor ring, so hand back an empty list rather than undefined.
      const items = Number.isInteger(count) && count > 0 ? cached.items.slice(0, count) : cached.items.slice();
      return { vendor: cached.vendor, items, attempts: [], cached: true, key: baseKey };
    }

    // Identical concurrent calls (subagent fan-outs) share one backend request.
    let entry = inflight.get(reqKey);
    let owner = false;
    if (!entry) {
      owner = true;
      const controller = new AbortController();
      entry = { controller, waiters: 0, settled: false, promise: null };
      entry.promise = runSearch(query, count, controller.signal, filters);
      inflight.set(reqKey, entry);
      entry.promise
        .then(
          () => {
            entry.settled = true;
          },
          () => {
            entry.settled = true;
          },
        )
        .finally(() => {
          if (inflight.get(reqKey) === entry) inflight.delete(reqKey);
        });
    }
    entry.waiters += 1;

    try {
      // Waiter-level cancellation: only *this* caller aborts when its own
      // signal fires; the shared request keeps running for other waiters.
      try {
        const value = await withAbort(entry.promise, signal);
        return owner ? value : { ...value, coalesced: true };
      } catch (err) {
        // The shared request died because every waiter left (including possibly
        // this one). If *our* signal did not fire, we were collateral damage:
        // re-run the search once for this caller instead of failing it.
        if (isCancelled(err) && !signal?.aborted && entry.controller.signal.aborted && !_retried) {
          if (inflight.get(reqKey) === entry) inflight.delete(reqKey);
          // Re-run the whole search() path so the retry is still coalesced and
          // still bounded by the concurrency semaphore.
          return search(query, count, { signal, filters, _retried: true });
        }
        throw err;
      }
    } finally {
      entry.waiters -= 1;
      if (entry.waiters <= 0 && !entry.settled) {
        // Nobody is waiting any more: stop the shared request so a cancelled
        // search cannot keep running (nor write its result into the cache).
        entry.controller.abort(new CancelledError("no waiters left"));
        if (inflight.get(reqKey) === entry) inflight.delete(reqKey);
      }
    }
  }

  return {
    search,
    runSearch,
    stats: () => ({ ...cache.stats(), inflight: inflight.size, vendors: vendorHealthSnapshot() }),
  };
}

// ---------------------------------------------------------------- render

function capText(text, maxChars) {
  return text.length > maxChars ? `${sliceChars(text, maxChars)}\n\n[TRUNCATED at ${maxChars} chars]` : text;
}

export function renderResult(result, { query, maxChars = NUMERIC_SPECS.WEBSEARCH_MAX_CHARS.def } = {}) {
  if (!result.vendor) {
    const attempts = result.attempts || [];
    if (!attempts.length) {
      return capText(
        [
          `No search vendor could run for "${query}".`,
          "No vendor was attempted — WEBSEARCH_VENDORS is empty or selects vendors that do not exist.",
          `Set WEBSEARCH_VENDORS to a comma-separated list of: ${VENDOR_NAMES.join(", ")}.`,
        ].join("\n"),
        maxChars,
      );
    }
    return capText(`All search vendors failed for "${query}".\nAttempts:\n- ${attempts.join("\n- ")}`, maxChars);
  }
  const lines = [];
  const tag = result.cached ? ", cached" : result.coalesced ? ", shared with a concurrent call" : "";
  lines.push(`${result.items.length} results for "${query}" (via ${result.vendor}${tag})`);
  if (result.attempts?.length) {
    lines.push(`Note: earlier vendors failed and were skipped — ${result.attempts.join("; ")}`);
  }
  lines.push("");
  result.items.forEach((it, i) => {
    lines.push(`${i + 1}. ${it.title}`);
    if (it.url) lines.push(`   ${it.url}`);
    if (it.date) lines.push(`   published: ${it.date}`);
    if (it.snippet) lines.push(`   ${it.snippet}`);
    lines.push("");
  });
  return capText(lines.join("\n").trim(), maxChars);
}

// ---------------------------------------------------------------- MCP

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export const TOOL_NAME = "web_search";
export const MAX_QUERY_CHARS = 1000;
export const MIN_NUM_RESULTS = 1;
export const MAX_NUM_RESULTS = 20;
export const DEFAULT_NUM_RESULTS = 8;
export const MAX_FILTER_DOMAINS = 20;
export const VALID_RECENCY = ["day", "week", "month", "year"];

export const TOOLS = [
  {
    name: TOOL_NAME,
    description:
      "Search the web. Rotates across multiple keyless search backends with automatic failover, so it stays available regardless of which chat model or provider the client uses. Returns titles, URLs and snippets, and reports which backend served the result.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: `Search query (1–${MAX_QUERY_CHARS} characters)` },
        numResults: {
          type: "integer",
          description: `Number of results to return (default ${DEFAULT_NUM_RESULTS}; non-integers are truncated, values are clamped to ${MIN_NUM_RESULTS}–${MAX_NUM_RESULTS})`,
        },
        includeDomains: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_FILTER_DOMAINS,
          description: `Optional list of domains to restrict results to (bare hostnames such as "github.com", max ${MAX_FILTER_DOMAINS})`,
        },
        excludeDomains: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_FILTER_DOMAINS,
          description: `Optional list of domains to exclude from results (bare hostnames such as "example.com", max ${MAX_FILTER_DOMAINS})`,
        },
        recency: {
          type: "string",
          enum: VALID_RECENCY,
          description: `Optional time range filter (${VALID_RECENCY.join(", ")})`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
];

export function describeValue(v) {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "string") return JSON.stringify(shorten(v, 60));
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  let json;
  try {
    json = JSON.stringify(v);
  } catch {
    json = undefined;
  }
  return `${Array.isArray(v) ? "array" : typeof v}${json ? ` ${shorten(json, 60)}` : ""}`;
}

export function parseNumResults(raw) {
  if (raw === undefined || raw === null) {
    return { value: DEFAULT_NUM_RESULTS, requested: DEFAULT_NUM_RESULTS, error: null };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return {
      value: DEFAULT_NUM_RESULTS,
      requested: raw,
      error: `Invalid params: "numResults" must be a finite number, received ${describeValue(raw)}. Expected an integer between ${MIN_NUM_RESULTS} and ${MAX_NUM_RESULTS}.`,
    };
  }
  const truncated = Math.trunc(raw);
  return {
    value: Math.min(Math.max(truncated, MIN_NUM_RESULTS), MAX_NUM_RESULTS),
    requested: raw,
    error: null,
  };
}

function parseDomainList(name, raw) {
  if (raw === undefined) return { value: [], error: null };
  if (!Array.isArray(raw)) {
    return {
      value: [],
      error: `Invalid params: "${name}" must be an array of domain names (max ${MAX_FILTER_DOMAINS}), received ${describeValue(raw)}.`,
    };
  }
  if (raw.length > MAX_FILTER_DOMAINS) {
    return {
      value: [],
      error: `Invalid params: "${name}" has ${raw.length} items; the maximum is ${MAX_FILTER_DOMAINS}.`,
    };
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return {
        value: [],
        error: `Invalid params: "${name}" entries must be non-empty domain strings, received ${describeValue(item)}.`,
      };
    }
    const norm = item.trim().toLowerCase();
    if (!isValidDomain(norm)) {
      return {
        value: [],
        error: `Invalid params: "${name}" contains invalid domain ${describeValue(item)}; expected a bare hostname like "example.com" without scheme, path, or whitespace.`,
      };
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return { value: out, error: null };
}

export function parseSearchFilters(args) {
  if (!args || typeof args !== "object") {
    return { value: null, error: null };
  }
  const inc = parseDomainList("includeDomains", args.includeDomains);
  if (inc.error) return { value: null, error: inc.error };
  const exc = parseDomainList("excludeDomains", args.excludeDomains);
  if (exc.error) return { value: null, error: exc.error };

  let recency = null;
  if (args.recency !== undefined) {
    if (typeof args.recency !== "string" || !VALID_RECENCY.includes(args.recency)) {
      return {
        value: null,
        error: `Invalid params: "recency" must be one of ${VALID_RECENCY.join(", ")}, received ${describeValue(args.recency)}.`,
      };
    }
    recency = args.recency;
  }

  if (!inc.value.length && !exc.value.length && !recency) {
    return { value: null, error: null };
  }
  const value = {};
  if (inc.value.length) value.includeDomains = inc.value;
  if (exc.value.length) value.excludeDomains = exc.value;
  if (recency) value.recency = recency;
  return { value, error: null };
}

export function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const ALLOWED_TOOL_ARGS = new Set(["query", "numResults", "includeDomains", "excludeDomains", "recency"]);

export function createMcpHandler({ config, engine, version = VERSION, send, log: logger = noop }) {
  const pendingCalls = new Map(); // JSON-RPC request id -> AbortController
  const serverInfo = { name: "websearch-ring", version };

  const ok = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => send(jsonRpcError(id, code, message));

  async function toolsCall(id, params, isNotification) {
    if (isNotification) {
      logger("ignoring tools/call without an id (notifications cannot be answered)");
      return;
    }
    const name = params?.name;
    if (name !== TOOL_NAME) {
      return fail(
        id,
        INVALID_PARAMS,
        `Invalid params: unknown tool ${describeValue(name)}. Available tools: ${TOOL_NAME}.`,
      );
    }
    if (config.errors.length) {
      return ok(id, { content: [{ type: "text", text: formatConfigError(config) }], isError: true });
    }
    const args = params?.arguments;
    if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) {
      return fail(id, INVALID_PARAMS, `Invalid params: "arguments" must be an object, received ${describeValue(args)}.`);
    }
    if (args) {
      const extra = Object.keys(args).filter((k) => !ALLOWED_TOOL_ARGS.has(k));
      if (extra.length) {
        return fail(
          id,
          INVALID_PARAMS,
          `Invalid params: unexpected argument(s) ${extra.map((k) => JSON.stringify(k)).join(", ")}. Allowed arguments: ${[...ALLOWED_TOOL_ARGS].join(", ")}.`,
        );
      }
    }
    const rawQuery = args?.query;
    if (typeof rawQuery !== "string" || !rawQuery.trim()) {
      return fail(id, INVALID_PARAMS, `Invalid params: "query" must be a non-empty string, received ${describeValue(rawQuery)}.`);
    }
    const query = rawQuery.trim();
    if (query.length > MAX_QUERY_CHARS) {
      return fail(id, INVALID_PARAMS, `Invalid params: "query" is ${query.length} characters long; the maximum is ${MAX_QUERY_CHARS}.`);
    }
    const parsed = parseNumResults(args?.numResults);
    if (parsed.error) return fail(id, INVALID_PARAMS, parsed.error);
    const count = parsed.value;
    if (parsed.requested !== count) logger(`numResults ${describeValue(parsed.requested)} adjusted to ${count}`);

    const parsedFilters = parseSearchFilters(args);
    if (parsedFilters.error) return fail(id, INVALID_PARAMS, parsedFilters.error);

    const controller = new AbortController();
    pendingCalls.set(id, controller);
    try {
      const searchOpts = parsedFilters.value
        ? { signal: controller.signal, filters: parsedFilters.value }
        : { signal: controller.signal };
      const result = await engine.search(query, count, searchOpts);
      return ok(id, {
        content: [{ type: "text", text: renderResult(result, { query, maxChars: config.maxChars }) }],
        isError: !result.vendor,
      });
    } catch (err) {
      // A cancelled request has no response by definition; the client moved on.
      if (isCancelled(err, controller.signal)) {
        logger(`request ${id} finished as cancelled — no response sent`);
        return;
      }
      logger(`tools/call ${id} failed: ${err?.stack || err}`);
      return ok(id, { content: [{ type: "text", text: `web_search failed: ${err?.message || err}` }], isError: true });
    } finally {
      if (pendingCalls.get(id) === controller) pendingCalls.delete(id);
    }
  }

  async function handle(msg) {
    const { id, method, params } = msg || {};
    const isNotification = id === undefined || id === null;

    if (typeof method !== "string" || !method) {
      if (isNotification) return;
      return fail(id, INVALID_REQUEST, `Invalid Request: "method" must be a non-empty string, received ${describeValue(method)}.`);
    }

    switch (method) {
      case "initialize": {
        if (isNotification) return;
        const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : null;
        const protocolVersion =
          requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
        return ok(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
        });
      }

      case "server/discover":
        if (isNotification) return;
        return ok(id, { protocolVersion: DEFAULT_PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo });

      case "notifications/initialized":
        return;

      case "notifications/cancelled": {
        const target = params?.requestId;
        const controller = pendingCalls.get(target);
        if (controller) {
          pendingCalls.delete(target);
          controller.abort(new CancelledError(`request ${target} cancelled by client`));
          logger(`request ${target} cancelled — aborting the in-flight search`);
        } else {
          logger(`ignoring cancel for request ${describeValue(target)} (not in flight)`);
        }
        return;
      }

      case "ping":
        if (isNotification) return;
        return ok(id, {});

      case "tools/list":
        if (isNotification) return;
        return ok(id, { tools: TOOLS });

      case "tools/call":
        return toolsCall(id, params, isNotification);

      default:
        if (isNotification) return;
        return fail(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  // Abort everything still in flight (used by tests/embedders; the stdio front
  // end deliberately does NOT call this on stdin EOF so one-shot pipes still get
  // their replies flushed).
  function abortAll(reason = "server shutting down") {
    const ids = [...pendingCalls.keys()];
    for (const id of ids) {
      const controller = pendingCalls.get(id);
      pendingCalls.delete(id);
      controller.abort(new CancelledError(`${reason} (request ${id})`));
    }
    return ids;
  }

  return { handle, pendingCalls, serverInfo, abortAll };
}

// ---------------------------------------------------------------- server

function ignorePipeError(stream) {
  if (typeof stream?.on === "function") {
    stream.on("error", (err) => {
      if (err?.code === "EPIPE") return;
      throw err;
    });
  }
}

export function startServer({
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  logger = log,
  exitOnClose = input === process.stdin && output === process.stdout,
} = {}) {
  ignorePipeError(output);
  if (exitOnClose) ignorePipeError(process.stderr);

  const config = parseConfig(env);
  if (!config.ok) {
    logger("configuration error(s) detected:");
    for (const e of config.errors) logger(`  - ${e}`);
    logger("every tools/call will return this error instead of searching; other MCP methods still work.");
  } else {
    logger(
      `config: vendors=${config.vendors.join(" -> ")} timeoutMs=${config.timeoutMs} maxChars=${config.maxChars} ttlMs=${config.ttlMs} cacheMax=${config.cacheMax} maxInflight=${config.maxInflight} cooldownMs=${config.cooldownMs} failureThreshold=${config.failureThreshold} bingHost=${config.bingHost}`,
    );
  }

  const cache = createCache({ ttlMs: config.ttlMs, maxEntries: config.cacheMax, log: logger });
  let sweepTimer = null;
  if (config.ttlMs > 0) {
    const sweepMs = Math.min(Math.max(Math.floor(config.ttlMs / 4), 1000), 60_000);
    sweepTimer = setInterval(() => {
      const removed = cache.sweep();
      if (removed) logger(`cache sweep removed ${removed} expired entries (entries ${cache.stats().size}/${config.cacheMax})`);
    }, sweepMs);
    // Never keep the process alive just to sweep the cache.
    sweepTimer.unref?.();
  }

  const engine = createSearchEngine({
    vendors: config.vendors,
    cache,
    timeoutMs: config.timeoutMs,
    exaApiKey: config.exaApiKey,
    tavilyApiKey: config.tavilyApiKey,
    braveApiKey: config.braveApiKey,
    searxngUrl: config.searxngUrl,
    bingHost: config.bingHost,
    lang: config.lang,
    ua: config.ua,
    maxInflight: config.maxInflight,
    cooldownMs: config.cooldownMs,
    failureThreshold: config.failureThreshold,
    log: logger,
  });

  const writeFrame = (m) => {
    try {
      output.write(`${JSON.stringify(m)}\n`);
    } catch (err) {
      if (err?.code !== "EPIPE") throw err;
    }
  };

  const handler = createMcpHandler({
    config,
    engine,
    version: VERSION,
    send: writeFrame,
    log: logger,
  });

  const rl = readline.createInterface({ input, terminal: false });
  const pending = new Set();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      logger("unparsable input line — replying with a JSON-RPC parse error");
      writeFrame(jsonRpcError(null, PARSE_ERROR, "Parse error: invalid JSON"));
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      logger("input line is not a JSON-RPC object — replying with an invalid-request error");
      writeFrame(jsonRpcError(null, INVALID_REQUEST, "Invalid Request: expected a JSON-RPC object"));
      return;
    }
    const task = handler
      .handle(msg)
      .catch((err) => {
        logger(`handler error: ${err?.stack || err}`);
        if (msg?.id !== undefined && msg?.id !== null) {
          writeFrame(jsonRpcError(msg.id, INTERNAL_ERROR, String(err?.message || err)));
        }
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  });

  let closed = false;
  const finishClose = async () => {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    await Promise.allSettled([...pending]);
    if (exitOnClose) await shutdown();
  };

  // Clients that pipe input and close stdin immediately (`... | node index.js`)
  // still need their replies flushed, so wait for in-flight handlers instead of
  // exiting (or aborting) at once.
  rl.on("close", () => {
    if (closed) return;
    closed = true;
    finishClose();
  });

  async function close({ abort = false } = {}) {
    if (abort) handler.abortAll("server closed");
    if (!closed) {
      closed = true;
      rl.close();
    }
    await finishClose();
  }

  logger(`ready — vendors: ${config.vendors.join(" -> ")}`);
  return { config, cache, engine, handler, close };
}

// process.exit() while libuv still has a closing socket/DNS handle trips
// "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)" (uv_async_send) on
// Windows, so shut down gracefully: close the fetch dispatcher's keep-alive
// sockets, then let the event loop drain on its own.
async function shutdown({ exitCode = 0, closeTimeoutMs = 500, backstopMs = 2000 } = {}) {
  process.exitCode = exitCode;
  try {
    const dispatcher = globalThis[Symbol.for("undici.globalDispatcher.1")];
    if (dispatcher && typeof dispatcher.close === "function") {
      let timer;
      const closed = await Promise.race([
        dispatcher.close().then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), closeTimeoutMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (!closed && typeof dispatcher.destroy === "function") {
        await dispatcher.destroy().catch(noop);
      }
    }
  } catch {
    /* keep-alive sockets are best-effort: never block the shutdown */
  }
  // Hard backstop in case something else still refs the event loop.
  const backstop = setTimeout(() => process.exit(exitCode), backstopMs);
  backstop.unref?.();
}

// Start only when executed directly: importing this module (tests, embedding)
// must never spawn the stdio server. Resolves symlinks (for npm bin / npx) and
// normalizes case on Windows so drive/folder casing mismatches still match.
export function isDirectInvocation(argv1 = process.argv[1], metaUrl = import.meta.url) {
  if (!argv1) return false;
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  try {
    const targetPath = fileURLToPath(metaUrl);
    try {
      return same(realpathSync(argv1), realpathSync(targetPath));
    } catch {
      return same(pathToFileURL(argv1).href, metaUrl);
    }
  } catch {
    return false;
  }
}

export const invokedDirectly = isDirectInvocation();
if (invokedDirectly) startServer();
