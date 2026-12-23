Give every agent in bb persistent, reasoned memory across threads, projects, and providers using [Honcho](https://honcho.dev). Honcho learns from your conversations in the background and brings back synthesized context, peer cards, and scoped recall whenever you start or continue work.

## What you get

- **Cross-provider memory**: Works uniformly with Claude Code, Codex, Pi, ACP, and bb harness through native tools and startup context.
- **Project-scoped and global recall**: Maps each bb project to a Honcho scope so agents can query project-specific decisions or global user preferences without cross-project leakage.
- **Configurable exclusions**: Exclude automated runs from `automations`, `workflows`, hidden worker threads, side chats, or custom origin plugins so background noise never pollutes your memory.
- **Durable sync with write receipts**: Captures conversation turns into a local SQLite outbox and tracks Honcho write receipts so messages are never lost across restarts.
- **Native tools and CLI**: Provides `honcho_chat`, `honcho_search`, and `honcho_context` tools for agents, plus `bb honcho` CLI commands and live status in Settings and the thread context card.

## How it works

When a thread starts, the plugin injects your cached peer card, workspace outline, and relevant session context into agent instructions. During work, agents call `honcho_chat`, `honcho_search`, or `honcho_context` when they need deeper recall. After each turn settles, non-excluded user and assistant messages are queued and uploaded to Honcho in the background.

## Requirements

Requires a [Honcho Cloud](https://app.honcho.dev) API key or a self-hosted Honcho v3 server URL configured in plugin settings (or `HONCHO_API_KEY` on the bb server). Consider disabling provider-native memory or other memory plugins to avoid conflicting stores.
