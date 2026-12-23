# bb-honcho (`bb-plugin-honcho`)

Persistent, cross-session AI memory for [bb](https://getbb.app) powered by [Honcho v3](https://honcho.dev).

## Features

- **Honcho v3 native topology**: Maps bb projects to Honcho **Scopes**, bb threads to Honcho **Sessions** (or shared per-project sessions), and keeps one unified user peer across providers.
- **Zero-cost startup injection**: Caches your Honcho peer card, workspace outline, and active session summary in SQLite and injects them synchronously via `bb.agents.configure`.
- **Native agent tools (all providers)**: Registers `honcho_chat`, `honcho_search`, and `honcho_context` across Claude Code, Codex, Pi, ACP, and bb harness.
- **Configurable exclusions**: Exclude `automations`, `workflows`, hidden worker threads, side chats, or any custom origin plugin IDs from both injection and capture.
- **Durable turn capture & write receipts**: Tracks per-thread sequence cursors in SQLite, batches uploads in a background service, and polls Honcho write receipts to refresh cached memory as soon as derivation completes.
- **CLI & UI**: `bb honcho status|chat|search|context|outline|sync|on|off`, a live Settings status card, a thread context card row, and a "Honcho Memory" inspector tab.

## Install

From a local checkout:

```bash
bb plugin install /path/to/bb-honcho
```

Configure your API key (or set `HONCHO_API_KEY` on the bb server):

```bash
bb plugin config honcho set apiKey <your-honcho-api-key>
```

## Development

```bash
npm install
npm test
npm run typecheck
bb plugin types --check
bb plugin build
bb plugin publish --check
```
