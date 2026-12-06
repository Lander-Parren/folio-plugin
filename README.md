# Folio plugin for Claude Code

Publish files and Claude artifacts to [Folio](https://folio-production-9caabc59.up.railway.app) for review, bring them back to work on, answer review comments, and keep linked files on the latest version.

## Install

```bash
claude plugin marketplace add Lander-Parren/folio-plugin
claude plugin install folio@folio
```

Then log in once: type `! folio login` in Claude Code, or run `folio login` in a terminal where the CLI is installed. Or skip this and ask Claude to share something: Claude runs `folio login` for you. It opens your browser; click **Allow** (sign in by email first if Folio asks). The MCP connection, the hooks and the `folio` CLI all use that login. If Claude Code was already running, type `/mcp` and reconnect **folio**.

Then say, in your own words: "deel dit met anna@example.com" or "share this with anna@example.com for review". Claude publishes the work if needed, tells you which addresses it will mail, and mails the invite. Claude Code normally asks you to confirm that call, but not in auto mode or when you always allowed the tool; that's why Claude names the addresses first.

`folio logout` forgets the token, and Folio revokes it. `folio login --token folio_pat_… --url <server>` is for CI and other places without a browser; `folio logout` leaves such a token valid in Folio.

## Upgrading from 1.0

1.0 had you save a token made in Folio with `folio login --token`. That token can't share, so Claude has no `share_artifact` tool. Run `folio login` once without `--token`: it replaces the saved token. Then reconnect **folio** in `/mcp` (or restart Claude Code). Revoke the old token under Connect an agent in Folio if you no longer need it.

## What it does

- **MCP tools** to publish, update, read and comment on artifacts in your Folio spaces, and to share an artifact with people by email.
- **Session start:** lists files linked to Folio (`.folio.json`), says which are behind, and mentions new open review comments.
- **Before Write/Edit:** if Folio has a newer version of a linked file without local changes, pulls it and blocks that edit, so Claude redoes its change on the latest version.
- **End of a turn:** pushes linked files that changed and have auto-push on (`folio autopush <path> on`, off by default).

The MCP connection points at the hosted Folio (`plugin/.mcp.json`). For another server, change that URL.

This repository is generated from the Folio app; changes made here are overwritten.

## License

[MIT](LICENSE). This covers the plugin only, not the Folio service it connects to.
