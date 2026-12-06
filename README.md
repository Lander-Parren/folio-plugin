# Folio plugin for Claude Code

Publish files and Claude artifacts to [Folio](https://folio-production-9caabc59.up.railway.app) for review, bring them back to work on, answer review comments, and keep linked files on the latest version.

## Install

```bash
claude plugin marketplace add Lander-Parren/folio-plugin
claude plugin install folio@folio
```

Then run `/mcp`, pick **folio** and sign in. The hooks and the `folio` CLI use a personal token: create one in Folio under **Connect an agent › CLI** and run `folio login --token folio_pat_… --url <server>` once.

## What it does

- **MCP tools** to publish, update, read and comment on artifacts in your Folio spaces.
- **Session start:** lists files linked to Folio (`.folio.json`) and says which are behind.
- **Before Write/Edit:** if Folio has a newer version of a linked file without local changes, pulls it and blocks that edit, so Claude redoes its change on the latest version.
- **End of a turn:** pushes linked files that changed and have auto-push on (`folio autopush <path> on`, off by default).

The MCP connection points at the hosted Folio (`plugin/.mcp.json`). For another server, change that URL.

This repository is generated from the Folio app; changes made here are overwritten.

## License

[MIT](LICENSE). This covers the plugin only, not the Folio service it connects to.
