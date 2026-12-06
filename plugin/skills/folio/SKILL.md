---
name: folio
description: Share work with other people for review or feedback, publish files or Claude artifacts to Folio, bring a Folio artifact back to work on, read and answer review comments, and keep local copies on the latest version. Use when the person wants to share or send something to someone ("deel dit met", "stuur dit naar", "laat Anna dit reviewen", "laat Anna dit bekijken", "share this with", "send this to ... for review", "get feedback from"), or mentions Folio, a folio link (/a/<slug>), or a file that has a .folio.json next to it.
---

# Folio

Folio holds versioned artifacts (pages, docs, decks, canvases, boards, sheets, dashboards) that people review with comments. You reach it two ways:

- **The `folio` MCP tools** (from this plugin): for content you hold in the conversation or in Claude artifacts. `claude_artifact_formats` explains how each Claude artifact kind maps to Folio.
- **The `folio` CLI** (on PATH): for files and folders in this project.

Both use one login. If the person is not logged in, the folio MCP server shows as needing auth and has no tools, and the CLI says `Not logged in to <server>. Run: folio login`. The session-start message says so when no login is saved. To log in:

1. Run `folio login` with the Bash tool timeout set to 300000 ms, or run it in the background and wait for it. It waits up to 5 minutes for the person, and the default timeout of 2 minutes would stop it.
2. Tell the person a browser tab opened and to click **Allow** there. If Folio asks them to sign in first, they enter their email and open the link Folio mails them. If no browser opened, give them the URL the command printed.
3. When it finishes, tell them to run `/mcp` and reconnect folio (or restart Claude Code) so the tools appear.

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

- **"Share this with ..." / "deel dit met ..." / "laat ... dit reviewen":** see "Sharing with people" below.
- **"Put this on Folio" / "publish for review":** use `publish_artifact` (or `folio push <path>`) with a clear title, and choose the `space` and `project` if the person named them; `list_spaces` shows the options. Give back the URL.
- **"Work on <folio link>":** use `get_artifact`, note `version.versionNumber`, and work from its content. For a file, use `folio pull <url> -o <path>`.
- **"What did reviewers say?":** use `list_comments` (or `folio comments <slug> --open`). Address each comment, publish the new version with `expected_version`, then `reply_to_comment`; resolve a thread only when the change fully answers it.

## Sharing with people

Answer in the language the person writes in.

1. **Publish first if needed.** If the work is not on Folio yet, publish it (`publish_artifact` with `source_id`, or `folio push <path>`). If it is, use its slug.
2. **Get the addresses.** Never guess an email address from a name. If the person gave a name and no address, ask for the address.
3. **Name the addresses before you share.** Tell the person which addresses will get a mail, then call `share_artifact` with `slug_or_id` and `emails` (up to 10). Claude Code normally asks them to confirm that call, but not in auto mode or when they always allowed the tool. Naming the addresses yourself makes sure they see them.
4. **Role.** New people get comment access. Pass `role` (`view`, `comment` or `edit`) only when the person asked for it. People who already have access keep their role unless `role` is given.
5. **Teams.** If they mean "het team" or "the team", pass `space` with the team name. This moves the artifact out of the person's Personal space into that team, so everyone in the team sees it. It only works from Personal.
6. **Report back.** Give the link (`url`). For each address, say what happened (`invited`, `role-updated`, `already-had-access`, `in-space`). If `mailed` is `false`, say that no mail went out for that address, for example because they were mailed recently or already have access.

`share_artifact` only exists with the login from `folio login` in the browser. If it isn't available, the connection uses something else: a sign-in from `/mcp`, or a token saved with `folio login --token` (how plugin 1.0 was set up). Run `folio login` as above, without `--token`; it replaces the saved token. Then ask the person to reconnect folio in `/mcp` (or restart Claude Code) and share again. If they don't want to log in, they can use **Share** in Folio.

## New review comments

At session start the plugin may mention new open review comments on linked files. Read them with `folio comments <slug> --open` and address them if the person wants that.
