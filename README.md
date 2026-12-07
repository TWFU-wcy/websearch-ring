# websearch-ring

[![CI](https://github.com/TWFU-wcy/websearch-ring/actions/workflows/ci.yml/badge.svg)](https://github.com/TWFU-wcy/websearch-ring/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TWFU-wcy/websearch-ring)](https://github.com/TWFU-wcy/websearch-ring/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**多后端轮询 · 熔断冷却 · 自动故障转移 · Keyless 优先** 的网页搜索 MCP Server。

一份 `index.js`，零 npm 依赖，接到任意支持 **stdio MCP** 的客户端即可稳定联网搜索——不绑模型、不绑厂商、不强制 API Key。

```text
3 results for "杭州周末天气" (via exa, cached)
1. 杭州天气预报…
   https://…
```

首行标明实际来源（`via exa` / `tavily` / `bing` / `duckduckgo` / `searxng` / `brave`），以及是否命中缓存（`, cached`）或被并发合并（`, shared with a concurrent call`）。

---

## 为什么需要它

| 痛点 | websearch-ring 的做法 |
|------|------------------------|
| 单一搜索 API 挂了 / 限流 | 按环顺序自动换下一家，并触发单厂商熔断冷却避免反复撞墙 |
| 不想管一堆 API Key | 默认 keyless 通道开箱即用，也可按需扩展 DuckDuckGo / 自建 SearXNG / Brave |
| 同样 query 被子代理打爆 | 有界 TTL 超集缓存 + 相同并发请求合并 |
| 长驻进程内存越用越多 | LRU 容量上限 + 周期清理，缓存不会无限增长 |
| 出站带用户标识 | **请求不携带任何用户标识** |
| 换模型后内置 websearch 不可用 | 独立 stdio MCP，客户端无关，附带标准 MCP `annotations` |

---

## 特性

- ✅ **多厂商轮盘**：内置 6 个后端——默认 `exa → tavily → bing`，可选开启 `duckduckgo`（keyless HTML）、`searxng`（自建实例）、`brave`（Brave Search API）；失败 / 超时 / 限流自动 failover
- ✅ **单厂商熔断冷却（Circuit Breaker）**：连续失败达到阈值（`WEBSEARCH_FAILURE_THRESHOLD`，默认 2）或遇到 HTTP 429 / 限流信号时**立即冷却**（`WEBSEARCH_COOLDOWN_MS`，默认 60s），将冷却中的厂商自动降权到队列末尾；冷却到期后半开试探恢复，全员冷却时自动回退原始顺序，客户端取消不计入失败
- ✅ **Keyless 优先，Key 仅走请求头**：可选 `EXA_API_KEY`（`x-api-key`）、`TAVILY_API_KEY`（`Authorization: Bearer`）、`BRAVE_API_KEY`（`X-Subscription-Token`）提升额度，凭据绝不拼入 URL
- ✅ **可选搜索过滤**：`web_search` 支持 `includeDomains`、`excludeDomains`、`recency`（`day` / `week` / `month` / `year`），自动适配全部 6 家厂商参数并按过滤条件隔离缓存
- ✅ **有界 TTL 超集缓存（Superset Cache Reuse）**：默认 20 分钟（`WEBSEARCH_TTL_MS`）+ 容量上限（`WEBSEARCH_CACHE_MAX`，默认 512 条，先清过期再按 LRU 淘汰）+ 周期过期清理；同 query + 同过滤条件下，先查 `numResults=8` 再查 `numResults=3` 直接切片命中缓存，0 次上游请求；若请求更大 `numResults` 则穿透刷新
- ✅ **标准 MCP `annotations`**：工具声明 `readOnlyHint: true`、`destructiveHint: false`、`idempotentHint: true`、`openWorldHint: true`，便于客户端识别为只读联网查询工具
- ✅ **并发合并与并发有界**：相同 query 并发只打一次后端；`WEBSEARCH_MAX_INFLIGHT`（默认 16）限制同时打到厂商的请求数，超出排队而非拒绝
- ✅ **支持取消**：`notifications/cancelled` 会真正中止上游请求或立刻移出排队队列，不写入缓存，也不触发熔断
- ✅ **响应体流式限长**：真实 `fetch()` 响应按字节流式读取并封顶 5MB，超限立即 cancel 流；非 2xx 响应同样主动 cancel body，避免 socket 泄漏
- ✅ **配置严格校验**：数值型、Header 型、主机名与 URL 变量非法时给出明确错误（变量名、收到的值、期望格式），不会被「全部厂商失败」吞掉
- ✅ **可审计、单文件、零依赖**：via 来源 + 失败 attempts + 截断标记 + stderr 诊断；一份 `index.js`，无构建、无 dependencies

---

## 快速开始

### 1. 测试（可选）

```bash
npm test                          # 确定性单测：75 项（67 项单元 + 8 项真实 stdio 进程），不联网，全绿才算通过
node smoke-test.mjs --offline     # 离线冒烟：initialize / tools/list(含 annotations) / 参数与过滤校验 / 取消
node smoke-test.mjs "杭州周末天气"  # 完整冒烟：真联网搜索 + 缓存断言
```

冒烟测试对每个响应做**真实断言**（响应 id 匹配、`content[0].text` 非空且格式正确、错误路径返回正确错误码、stdout 只有 JSON-RPC 帧），任何一条不满足即 `exit 1` 并打印原因。

关于缓存断言：测试**先等第一个搜索返回，再发一个参数完全相同的请求**，断言首行为 `(via …, cached)`，并断言服务端 stderr 里 `vendor … served` 只出现一次（上游没有被重复访问）、出现 `cache hit for …`。

> 注意区分两个标记：同一批次（未等返回）连发相同请求走的是 inflight 合并，首行是 `shared with a concurrent call`；只有**前一次已经返回**的相同请求（或更小 `numResults` 的超集请求）才会命中缓存并显示 `, cached`。

### 2. 接入（npm / `npx` 或本地路径）

推荐直接通过 `npx -y websearch-ring` 免克隆接入，也可以 clone 后用本地绝对路径启动。

**方式 A — CLI（例：Claude Code）**

```bash
# 直接使用 npm 包（推荐）
claude mcp add websearch-ring -- npx -y websearch-ring

# 或使用本地克隆路径
claude mcp add websearch-ring -- node /absolute/path/to/websearch-ring/index.js
```

**方式 B — 通用 `mcpServers` JSON**  
（Claude Desktop、Cursor 等；Codex 等 TOML 客户端把同样字段改成对应格式即可）

```json
{
  "mcpServers": {
    "websearch-ring": {
      "command": "npx",
      "args": ["-y", "websearch-ring"],
      "env": {
        "WEBSEARCH_VENDORS": "exa,tavily,bing",
        "WEBSEARCH_TIMEOUT_MS": "12000",
        "WEBSEARCH_TTL_MS": "1200000",
        "WEBSEARCH_MAX_CHARS": "12000",
        "WEBSEARCH_CACHE_MAX": "512",
        "WEBSEARCH_COOLDOWN_MS": "60000",
        "WEBSEARCH_FAILURE_THRESHOLD": "2"
      }
    }
  }
}
```

如果希望全局安装：

```bash
npm install -g websearch-ring
```

安装后可直接把 `"command"` 设为 `"websearch-ring"`（`args: []`）；也支持本地路径 `"command": "node", "args": ["/absolute/path/to/websearch-ring/index.js"]`。任何支持 **command + args + env** 的 MCP 客户端都是同一套路（已正确解析 symlink 与 Windows 路径大小写）。

---

## 环境变量（全部可选）

| 变量 | 默认 | 合法范围 | 说明 |
|------|------|----------|------|
| `WEBSEARCH_VENDORS` | `exa,tavily,bing` | `exa` / `tavily` / `bing` / `duckduckgo` / `searxng` / `brave` 的逗号列表 | 轮转顺序；未知名字视为配置错误 |
| `WEBSEARCH_TIMEOUT_MS` | `12000` | 整数 1–600000 | 单厂商超时（ms） |
| `WEBSEARCH_MAX_CHARS` | `12000` | 整数 1–10000000 | 返回文本上限（字符数） |
| `WEBSEARCH_TTL_MS` | `1200000` | 整数 0–2592000000 | 缓存 TTL（ms）；`0` 关闭缓存 |
| `WEBSEARCH_CACHE_MAX` | `512` | 整数 1–100000 | 缓存条目上限（超出先清过期再按 LRU 淘汰）；默认 512 条约 4MB |
| `WEBSEARCH_MAX_INFLIGHT` | `16` | 整数 1–256 | 同时进行的厂商请求数上限；超出的查询**排队等待**（stderr 提示），不报错 |
| `WEBSEARCH_COOLDOWN_MS` | `60000` | 整数 0–3600000 | 厂商触发熔断后的冷却时长（ms）；`0` 关闭熔断冷却 |
| `WEBSEARCH_FAILURE_THRESHOLD` | `2` | 整数 1–20 | 连续非取消失败达到该次数进入冷却；HTTP 429 / 限流响应会**立即**触发冷却 |
| `WEBSEARCH_BING_HOST` | `cn.bing.com` | 合法裸域名（无协议/路径/空白） | Bing 搜索主机名，国际版可设为 `www.bing.com` |
| `WEBSEARCH_LANG` | `zh-CN,zh;q=0.9,en;q=0.8` | 单行非空字符串 | 传给 Bing / DuckDuckGo / SearXNG 的 `Accept-Language` 请求头；自动去空白、拒绝 CR/LF |
| `EXA_API_KEY` | （空） | 单行非空字符串 | 空则 keyless；仅通过 `x-api-key` 请求头发送，不进入 URL；拒绝 CR/LF |
| `TAVILY_API_KEY` | （空） | 单行非空字符串 | 空则 keyless；通过 `Authorization: Bearer` 发送；拒绝 CR/LF |
| `SEARXNG_URL` | （空） | `http://` 或 `https://` URL | 自建 SearXNG 实例根地址（自动去除末尾 `/`）；启用 `searxng` 厂商时必填，非法 URL 报配置错误 |
| `BRAVE_API_KEY` | （空） | 单行非空字符串 | Brave Search API Key；仅通过 `X-Subscription-Token` 请求头发送，不进入 URL；启用 `brave` 厂商时必填，拒绝 CR/LF |
| `WEBSEARCH_UA` | Chrome UA | 单行非空字符串 | Bing / DuckDuckGo / SearXNG 请求 UA；自动去空白、拒绝 CR/LF |

### 扩展厂商示例

- **纯 Keyless 扩展（加 DuckDuckGo 兜底）**：`WEBSEARCH_VENDORS=exa,tavily,bing,duckduckgo`（DuckDuckGo 使用 `https://html.duckduckgo.com/html/`；返回 HTTP 202 会被识别为限流并触发快速冷却）
- **海外 / 英文场景调整 Bing**：`WEBSEARCH_BING_HOST=www.bing.com`、`WEBSEARCH_LANG=en-US,en;q=0.9`
- **接入自建 SearXNG**：`WEBSEARCH_VENDORS=searxng,exa,tavily,bing` + `SEARXNG_URL=http://127.0.0.1:8080`（需实例开启 `json` 输出格式）
- **接入 Brave Search API**：`WEBSEARCH_VENDORS=brave,exa,tavily,bing` + `BRAVE_API_KEY=...`

**所有配置项严格校验**，三种情况行为确定：

1. **未设置 / 仅空白** → 用默认值；
2. **合法值** → 生效；
3. **非法值**（如 `12s`、`1.5`、`0x10`、超范围、负数、含换行的 Header、非法主机名或非 `http(s)://` URL）→ 回落到默认值，**并且**服务器在 stderr 和每一次 `tools/call` 的返回里给出明确错误，例如：

```text
websearch-ring is misconfigured, so no search was performed. Fix the environment variable(s) below and restart the MCP server:
- WEBSEARCH_TIMEOUT_MS="12s" is not a valid number: expected an integer between 1 and 600000 (received "12s").
```

配置错误时 `initialize` / `tools/list` / `ping` 仍正常工作，只是不会发起任何搜索——这样错误一定能被调用方看到，而不是伪装成「全部厂商失败」。

---

## 架构与调用流程

![websearch-ring 架构图：MCP 客户端 → stdio → 处理器 → 搜索编排 → 厂商适配器](docs/websearch-ring-architecture.png)

要点：

1. **优先级**：超集缓存命中 → inflight 合并 → 按健康状态排序跑轮转（不可颠倒）
2. **超集缓存命中**：以 `cacheBaseKey(query, filters)`（规范化搜索词 + 排序去重后的过滤条件）为键存储 `{ vendor, items, requestedCount }`。当未过期缓存满足 `items.length >= count || requestedCount >= count` 时直接切片 `items.slice(0, count)` 返回，不访问上游、不续 TTL；若请求更大的 `numResults` 则穿透上游并在成功后刷新缓存。不同过滤条件互相隔离
3. **熔断冷却**：每厂商维护 `{ failures, cooldownUntil, trips, lastError }`（可通过 `engine.stats().vendors` 查看）。执行轮转时健康或冷却已到期（半开）的厂商排在前面，冷却中的厂商移到后面；若全部厂商都在冷却中则回退原始配置顺序。成功时清空失败计数并记录恢复日志；客户端取消（`CancelledError`）绝不计入失败
4. **仅厂商成功** 时写入缓存；合并方与全失败都不写
5. **缓存有界**：超过 `WEBSEARCH_CACHE_MAX` 先清理过期条目，再按 LRU 淘汰最久未用条目（stderr 打印淘汰日志）；此外有 `unref()` 定时器（TTL/4，1–60 秒）周期清理，不会拖住进程退出
6. **取消**：`notifications/cancelled` 会 abort 对应请求的上游 fetch，清理 inflight 记录，**不写缓存也不回包**；并发合并时**只有发起取消的调用方失败**，其余等待方继续拿到结果；stdin 关闭时**等待在途请求回包后再退出**（one-shot pipe 友好）
7. **全失败**：正常返回 `vendor: null` + `attempts`，仍走 `render`，`isError: true`
8. **标记**：`cached` > `coalesced`（shared）> 空；有失败才出 Note 行
9. **配置错误**：直接返回配置错误文本（`isError: true`），不进入厂商轮转

---

## 工具接口

**Tool:** `web_search`

**MCP Annotations:**

```json
{
  "readOnlyHint": true,
  "destructiveHint": false,
  "idempotentHint": true,
  "openWorldHint": true
}
```

**输入参数：**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `query` | string | ✅ | 搜索词，非空、去首尾空格、最长 1000 字符 |
| `numResults` | integer | | 默认 8；**非整数向下取整**（`3.7`→`3`）、越界钳制到 1–20（`0`→`1`，`99`→`20`） |
| `includeDomains` | string[] | | 可选，限制仅返回指定域名结果；最多 20 个合法裸域名（如 `["github.com", "nodejs.org"]`），自动去空白、转小写并去重，拒绝协议/路径/空白 |
| `excludeDomains` | string[] | | 可选，排除指定域名结果；校验规则同 `includeDomains` |
| `recency` | string | | 可选，时间范围过滤：`day` / `week` / `month` / `year` |

各厂商过滤参数映射：

| 厂商 | 域名过滤 | 时间范围（`recency`） |
|------|----------|------------------------|
| `exa` | `includeDomains` / `excludeDomains` | `startPublishedDate`（UTC ISO 时间） |
| `tavily` | `include_domains` / `exclude_domains` | `time_range`（`day` / `week` / `month` / `year`） |
| `bing` | 查询中拼接 `site:` / `-site:` | `filters=ex1:"ez1"\|"ez2"\|"ez3"`（支持 `day` / `week` / `month`） |
| `duckduckgo` | 查询中拼接 `site:` / `-site:` | `df=d\|w\|m\|y` |
| `searxng` | 查询中拼接 `site:` / `-site:` | `time_range`（`day` / `week` / `month` / `year`） |
| `brave` | 查询中拼接 `site:` / `-site:` | `freshness=pd\|pw\|pm\|py` |

非法输入返回明确的 JSON-RPC 错误，而不是静默替换：

| 情况 | 返回 |
|------|------|
| `query` 缺失 / 非字符串 / 全空白 | `-32602 Invalid params: "query" must be a non-empty string, received …` |
| `query` 超过 1000 字符 | `-32602 Invalid params: "query" is N characters long; the maximum is 1000.` |
| `numResults` 非数字（如 `"3"`、`NaN`） | `-32602 Invalid params: "numResults" must be a finite number, received …` |
| `includeDomains` / `excludeDomains` 非数组、超 20 项、含非字符串或非法域名（如含 `https://` 或路径） | `-32602 Invalid params: "includeDomains" / "excludeDomains" …` |
| `recency` 不在 `day, week, month, year` 内 | `-32602 Invalid params: "recency" must be one of day, week, month, year, received …` |
| 传入未声明的额外参数（如 `limit`） | `-32602 Invalid params: unexpected argument(s) …`（与 `additionalProperties: false` 一致） |
| 缺少或非法 `method` 字段 | `-32600 Invalid Request: "method" must be a non-empty string` |
| 未知 tool / 未知方法 | `-32602` / `-32601` |
| 请求体不是合法 JSON | `-32700 Parse error`（`id: null`） |
| 全部厂商失败 | 正常响应 + `isError: true` + `Attempts:` 列表 |

---

## 测试、CI 与发布

| 命令 | 内容 | 是否联网 |
|------|------|----------|
| `npm test` | `test/unit.test.mjs`（67 项：配置与主机名/URL 校验、熔断冷却、实体解码、6 家厂商解析与过滤映射、流式响应限长、超集缓存复用与淘汰/过期、并发合并、信号量与取消、render、MCP annotations 与 JSON-RPC 协议）+ `test/server.test.mjs`（8 项真实 stdio 进程：配置错误、annotations 与过滤参数校验、协议错误码、取消、import 无副作用、优雅退出） | 否，确定性 |
| `node smoke-test.mjs --offline` | 离线冒烟：协议 + `annotations` + 参数/过滤校验 + 取消断言 | 否 |
| `node smoke-test.mjs "query"` | 完整冒烟：真实搜索 + 缓存命中断言 | 是 |

- **CI（`.github/workflows/ci.yml`）**：阻塞 job 在 **Ubuntu（Node 18 / 20 / 22）与 Windows（Node 20）** 矩阵上运行语法检查、`npm test` 和 `node smoke-test.mjs --offline`（离线、确定性，失败即红灯）；真实联网冒烟是独立、非阻塞 job（`continue-on-error: true`，支持 `workflow_dispatch` 手动触发）。
- **自动发布（`.github/workflows/release.yml`）**：推送 `v*` 标签（或手动 `workflow_dispatch`）时自动校验标签与 `package.json` 版本一致、运行语法检查 / `npm test` / 离线冒烟，并通过 `npm publish --provenance --access public` 发布到 npm（支持 npm Trusted Publishing / `NPM_TOKEN`）。

---

## 与同类方案的差异

1. **最轻**：单文件、零依赖，`npx -y websearch-ring` 即开即用
2. **Keyless-first + 可插拔后端**：默认零 Key 开箱可用，可按需组合 Exa / Tavily / Bing / DuckDuckGo / SearXNG / Brave
3. **高可用闭环**：熔断冷却 + 有界超集缓存 + 并发合并 + 可取消同时具备
4. **可审计 & 标准 MCP**：`via` / `attempts` 透明、配置错误不被吞、标准 `annotations` 与严格参数校验

> **最轻量的高可用搜索环：一份 index.js，`WEBSEARCH_VENDORS` 自定义的厂商顺序自动熔断与故障转移 + 有界 TTL 超集缓存 + 并发合并。**

---

## 许可证

MIT
