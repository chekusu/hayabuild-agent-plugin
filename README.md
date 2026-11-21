# Hayabuild agent plugin

Fast Mac builds your agent drives: build and test iOS, macOS and watchOS apps on Apple silicon Macs with warm caches,
try the app in a live cloud simulator, read the result and the log, and ship to TestFlight. https://haya.build

MCP endpoint: `https://api.haya.build/mcp` (OAuth with your Hayabuild account).

| Host | Install |
| --- | --- |
| Claude Code | `/plugin marketplace add chekusu/hayabuild-agent-plugin`, then `/plugin install hayabuild@hayabuild` |
| Codex | `codex plugin marketplace add chekusu/hayabuild-agent-plugin`, then `codex plugin add hayabuild@hayabuild` |
| Cursor | Cursor Marketplace, or copy `plugins/hayabuild` to `~/.cursor/plugins/local/` |
| Gemini CLI | `gemini extensions install https://github.com/chekusu/hayabuild-agent-plugin` |
| VS Code / Copilot, other MCP hosts | Add the remote MCP server `https://api.haya.build/mcp` (MCP Registry: `build.haya/hayabuild`) |

See [CONNECTORS.md](CONNECTORS.md) for more hosts. Generated from `chekusu/haya.build` `app/agent-plugin`; do not edit here.
