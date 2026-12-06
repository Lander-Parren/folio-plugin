---
name: folio
description: Publish files or Claude artifacts to Folio for review, bring a Folio artifact back to work on, read and answer review comments, and keep local copies on the latest version. Use when the person mentions Folio, a folio link (/a/<slug>), sharing work for review or feedback, or a file that has a .folio.json next to it.
---

# Folio

Folio holds versioned artifacts (pages, docs, decks, canvases, boards, sheets, dashboards) that people review with comments. You reach it two ways:

- **The `folio` MCP tools** (from this plugin; sign in once through `/mcp`): for content you hold in the conversation or in Claude artifacts. `claude_artifact_formats` explains how each Claude artifact kind maps to Folio.
- **The `folio` CLI** (on PATH): for files and folders in this project. It needs a token once: `folio login --token <token> --url <server>`, made in Folio under "Connect an agent" > CLI.

## Rules that keep everyone on the latest version

1. **One source, one artifact.** When you publish something that already has an identity (a Claude artifact URL, a file path), pass it as `source_id` (CLI: `--source`). Publishing it again then adds a version instead of a copy, and identical content adds nothing.
2. **Always say which version you built on.** `update_artifact` needs `expected_version`: the version you last read. If Folio answers that a newer version exists, read it with `get_artifact`, redo your change on top of it, and try again. Never force over someone else's version unless the person says so.
3. **Check before you edit something you read earlier.** Call `check_artifacts` with the slugs and versions you hold. Files: `folio status --all`.
4. **Linked files.** `folio push <path>` and `folio pull <slug|url> -o <path>` write `.folio.json`, which remembers the artifact and version. After that, `folio push <path>` publishes the next version and refuses if Folio moved on, and `folio sync` brings both sides together. Decks and canvases are folders (`project/` plus `assets/`).

## What this plugin does on its own

- At session start it lists the linked files in this project and says which are behind.
- Before you edit a linked file that Folio has moved past, it pulls the new version and blocks that edit. Read the file again and redo your change.
- `folio autopush <path> on` makes it push that file at the end of every turn that changed it. It is off by default: pushing makes your change visible to everyone in that space, so only turn it on when the person asks.

## Common requests

- **"Put this on Folio" / "share for review":** use `publish_artifact` (or `folio push <path>`) with a clear title, and choose the `space` and `project` if the person named them; `list_spaces` shows the options. Give back the URL.
- **"Work on <folio link>":** use `get_artifact`, note `version.versionNumber`, and work from its content. For a file, use `folio pull <url> -o <path>`.
- **"What did reviewers say?":** use `list_comments` (or `folio comments <slug> --open`). Address each comment, publish the new version with `expected_version`, then `reply_to_comment`; resolve a thread only when the change fully answers it.
