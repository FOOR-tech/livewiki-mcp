# @foor.tech/livewiki-mcp

[![LiveWiki MCP server](https://glama.ai/mcp/servers/FOOR-tech/livewiki-mcp/badges/score.svg)](https://glama.ai/mcp/servers/FOOR-tech/livewiki-mcp)

**<a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">LiveWiki</a>** over **MCP** — turn your team's knowledge base into a pluggable tool for any MCP-capable AI client (Claude Code, OpenAI Codex, Cursor, Zed, GitHub Copilot, …).

One index, many clients. Your AI tools query the same authoritative wiki your team already edits.

> New to LiveWiki? Spin up a workspace at **<a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">livewiki.foor.tech</a>**, drop in a Confluence export, MediaWiki dump, or a folder of docs — then plug this MCP server into your editor and ask questions across everything.

---

## What it gives your AI

Five tools, all scoped to the tenant you configure:

| Tool | Purpose |
|---|---|
| `livewiki_search` | Semantic (default) or keyword search across pages. Optional `wiki_slugs: string[]` to scope to one or several wikis. |
| `livewiki_ask` | RAG Q&A with source citations — ideal when the user has a direct question. Optional `wiki_slugs: string[]` to scope the retrieval. |
| `livewiki_list_wikis` | Discover the wikis available in the workspace. |
| `livewiki_list_pages` | List pages in a specific wiki. |
| `livewiki_get_page` | Read the full markdown body of a page. |

### Scoping to specific wikis

Both `livewiki_search` and `livewiki_ask` accept an optional `wiki_slugs` array. Examples:

```jsonc
// One wiki
{ "query": "refunds on staging", "wiki_slugs": ["runbooks"] }

// Two or three wikis — the model picks a union
{ "question": "how do we onboard a new hire?", "wiki_slugs": ["onboarding", "engineering-handbook"] }

// Omit entirely to search every wiki in the workspace
{ "query": "incident response" }
```

Call `livewiki_list_wikis` first if your assistant doesn't already know which slugs exist. The deprecated singular `wiki_slug` is still accepted as an alias for a one-element array — `wiki_slugs` takes precedence if both are passed.

Retrieval runs server-side on <a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">LiveWiki</a>'s backend — **<a href="https://www.heliosdb.com/lite.html" target="_blank" rel="noopener">HeliosDB</a>** (PostgreSQL-compatible own-engine with the native vector storage and managed for HA) stores content + embeddings; **<a href="https://www.voyageai.com/" target="_blank" rel="noopener">Voyage AI</a>** (`voyage-3.5-lite`, 1024-dim) produces the vectors at ingest time. Your AI client pays only for the tokens in its own prompt, not for re-embedding on every query.

---

## Install

Pick whichever style fits your workflow:

**Run on demand (recommended for editors)** — no install needed; each session fetches the latest:

```bash
npx -y @foor.tech/livewiki-mcp
```

**Global install** — put `livewiki-mcp` on your PATH:

```bash
npm install -g @foor.tech/livewiki-mcp
livewiki-mcp --base-url=https://livewiki-api.foor.tech --tenant=my-workspace --token=lw_…
```

**Per-project install** — pin an exact version:

```bash
npm install --save-dev @foor.tech/livewiki-mcp
npx livewiki-mcp
```

All editor snippets below use the `npx -y` form — it's stateless and works across machines without pre-installation.

---

## Configure

Three environment variables (or equivalent CLI flags):

| Variable | Flag | Example |
|---|---|---|
| `LIVEWIKI_API_URL` | `--base-url` | `https://livewiki-api.foor.tech` |
| `LIVEWIKI_TENANT` | `--tenant` | `my-workspace` |
| `LIVEWIKI_API_TOKEN` | `--token` | `lw_…` (Settings → API tokens) |

Generate a token in your <a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">LiveWiki</a> workspace under **Settings → API tokens** (direct link: <a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">`livewiki.foor.tech/&lt;your-tenant&gt;/settings`</a>). The token is shown **once** at creation — copy it immediately; only a short prefix is retained afterwards.

---

## Streamable HTTP

`npx @foor.tech/livewiki-mcp` stays a stdio server. For a hosted endpoint (what [mcptry](https://mcptry.com/methodology) can score), start the stateless Streamable HTTP transport:

```bash
LIVEWIKI_API_URL=https://livewiki-api.foor.tech \
LIVEWIKI_ALLOWED_ORIGINS=https://livewiki.foor.tech \
LIVEWIKI_HTTP_HOST=127.0.0.1 \
LIVEWIKI_HTTP_PORT=8787 \
npx -y @foor.tech/livewiki-mcp --http
```

The process listens on `http://127.0.0.1:8787/mcp`. Bind `LIVEWIKI_HTTP_HOST=0.0.0.0` only behind a reverse proxy. Installing this package does not publish `https://livewiki-api.foor.tech/mcp`; that host still has to route `/mcp` at the API.

| Variable | Default | Purpose |
|---|---|---|
| `LIVEWIKI_HTTP_HOST` | `127.0.0.1` | Bind address. Localhost unless a proxy terminates traffic. |
| `LIVEWIKI_HTTP_PORT` | `8787` | Bind port. |
| `LIVEWIKI_HTTP_PATH` | `/mcp` | MCP endpoint path. |
| `LIVEWIKI_ALLOWED_ORIGINS` | empty | Browser `Origin` values allowed to call the endpoint. A missing `Origin` is allowed. Any other `Origin` is rejected. |
| `LIVEWIKI_ALLOWED_HOSTS` | empty | Optional `Host` allowlist. Empty allows any host. |
| `LIVEWIKI_TRUST_PROXY` | off | When `true`, rate limits use the first `X-Forwarded-For` address. Leave off unless the proxy is yours. |
| `LIVEWIKI_RATE_LIMIT_BURST` | `30` | Token-bucket size per client IP for unauthenticated methods. |
| `LIVEWIKI_RATE_LIMIT_RPS` | `5` | Tokens added per second. `0` disables refill. |

`initialize`, `notifications/initialized`, `ping`, and `tools/list` need no credential. Their bodies are a fixed catalog: no workspace slug, name, or count, and they do not call the API. `tools/call` and every other method require `Authorization: Bearer <token>`. On a multi-tenant deployment, also send `X-LiveWiki-Tenant: <slug>`. Do not set `LIVEWIKI_API_TOKEN` on the hosted process (it is ignored) and do not set `LIVEWIKI_TENANT` unless the process serves one workspace.

A tool call without a bearer token gets HTTP 401 and `WWW-Authenticate: Bearer realm="livewiki-mcp"`. The token is forwarded only to `LIVEWIKI_API_URL` and is not written to logs or responses.

---

## Wire it into your editor

### Claude Code

`~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "livewiki": {
      "command": "npx",
      "args": ["-y", "@foor.tech/livewiki-mcp"],
      "env": {
        "LIVEWIKI_API_URL": "https://livewiki-api.foor.tech",
        "LIVEWIKI_TENANT": "my-workspace",
        "LIVEWIKI_API_TOKEN": "lw_…"
      }
    }
  }
}
```

Restart Claude Code or run `/mcp` to verify.

### OpenAI Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.livewiki]
command = "npx"
args = ["-y", "@foor.tech/livewiki-mcp"]
env = { LIVEWIKI_API_URL = "https://livewiki-api.foor.tech", LIVEWIKI_TENANT = "my-workspace", LIVEWIKI_API_TOKEN = "lw_…" }
```

### Cursor

`.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "livewiki": {
      "command": "npx",
      "args": ["-y", "@foor.tech/livewiki-mcp"],
      "env": {
        "LIVEWIKI_API_URL": "https://livewiki-api.foor.tech",
        "LIVEWIKI_TENANT": "my-workspace",
        "LIVEWIKI_API_TOKEN": "lw_…"
      }
    }
  }
}
```

### Zed

`~/.config/zed/settings.json`:

```json
{
  "context_servers": {
    "livewiki": {
      "command": {
        "path": "npx",
        "args": ["-y", "@foor.tech/livewiki-mcp"],
        "env": {
          "LIVEWIKI_API_URL": "https://livewiki-api.foor.tech",
          "LIVEWIKI_TENANT": "my-workspace",
          "LIVEWIKI_API_TOKEN": "lw_…"
        }
      }
    }
  }
}
```

### GitHub Copilot (VS Code 1.95+)

`.vscode/mcp.json` (project) or user settings:

```json
{
  "servers": {
    "livewiki": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@foor.tech/livewiki-mcp"],
      "env": {
        "LIVEWIKI_API_URL": "https://livewiki-api.foor.tech",
        "LIVEWIKI_TENANT": "my-workspace",
        "LIVEWIKI_API_TOKEN": "lw_…"
      }
    }
  }
}
```

---

## Scope guidance for your model

Include a short prompt hint in your `CLAUDE.md` / `.cursorrules` / etc. so the model reaches for LiveWiki in the right situations:

> You have access to a LiveWiki workspace via `livewiki_*` tools.
> When the user asks a "how do we…", "where is the doc for…", "what did we decide about…" style question that may be answered by team docs, call `livewiki_ask` first. If that returns low-relevance sources, fall back to `livewiki_search` with `mode: "semantic"`.

---

## What LiveWiki is

<a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">LiveWiki</a> is an AI-powered wiki platform — modern MediaWiki replacement with auto-organize, stale detection, RAG Q&A, cross-links, and migration tools (MediaWiki, Confluence XML/HTML/Cloud, drop-and-organize for arbitrary files). This package is the MCP surface that exposes its retrieval to external AI clients.

Learn more and create a workspace: **<a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">livewiki.foor.tech</a>**

---

## Development

```bash
git clone https://github.com/FOOR-tech/livewiki-mcp
cd livewiki-mcp
npm install
npm run build
LIVEWIKI_API_URL=… LIVEWIKI_TENANT=… LIVEWIKI_API_TOKEN=… node dist/cli.js
```

The default server speaks MCP over stdio. `--http` (or `LIVEWIKI_TRANSPORT=http`) speaks stateless Streamable HTTP on `/mcp`. `npm test` runs the stdio and HTTP checks.

---

## Links

- **LiveWiki**: <a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">livewiki.foor.tech</a>
- **HeliosDB**: <a href="https://www.heliosdb.com/lite.html" target="_blank" rel="noopener">heliosdb.com/lite.html</a>
- **Voyage AI**: <a href="https://www.voyageai.com/" target="_blank" rel="noopener">voyageai.com</a>
- **Source**: <a href="https://github.com/FOOR-tech/livewiki-mcp" target="_blank" rel="noopener">github.com/FOOR-tech/livewiki-mcp</a>
- **npm**: <a href="https://www.npmjs.com/package/@foor.tech/livewiki-mcp" target="_blank" rel="noopener">npmjs.com/package/@foor.tech/livewiki-mcp</a>
- **MCP spec**: <a href="https://modelcontextprotocol.io/" target="_blank" rel="noopener">modelcontextprotocol.io</a>

---

## License

MIT © <a href="https://livewiki.foor.tech/" target="_blank" rel="noopener">foor.tech</a>
