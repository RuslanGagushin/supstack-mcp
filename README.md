# supstack-mcp

An [MCP](https://modelcontextprotocol.io) server for [Supstack](https://github.com/RuslanGagushin/supstack). It lets Claude or any MCP client read, search and edit notes and file them into notebooks.

The server works on the vault folder itself. It uses the app's Markdown and frontmatter, and puts deleted notes in `.trash`. The app does not have to be running; if it is, it picks the changes up from disk.

## Set up

You need [Node.js](https://nodejs.org) 20 or newer and the path of your vault folder (the one with `cards/` in it).

**Claude Code**

```bash
claude mcp add supstack -- npx -y github:RuslanGagushin/supstack-mcp "/path/to/vault"
```

**Claude Desktop** — add to `claude_desktop_config.json` (Settings › Developer › Edit Config):

```json
{
  "mcpServers": {
    "supstack": {
      "command": "npx",
      "args": ["-y", "github:RuslanGagushin/supstack-mcp", "/path/to/vault"]
    }
  }
}
```

Any other MCP client: run `npx -y github:RuslanGagushin/supstack-mcp <vault folder>` as a stdio server.

Options:

| | |
|---|---|
| `--read-only` (or `SUPSTACK_READ_ONLY=1`) | Leave out every tool that changes the vault |
| `SUPSTACK_VAULT` | The vault folder, when it is not given as an argument |

## Tools

| Tool | What it does |
|---|---|
| `vault_info` | Today's date, note and notebook counts, the top-level notebooks and notes, and the tags |
| `list_notes` | The notes in a notebook, in the app's order, any number of levels down |
| `read_note` | A note's Markdown, its notebooks, the notes inside it, incoming links and checklist counts |
| `search_notes` | Notes with every word of a query, with `+tag` / `-tag` filters; title matches first |
| `daily_note` | The daily note of a day, created if it is not there |
| `create_note` | A new note, in notebooks, with tags and an icon; the notebook's template is applied |
| `edit_note` | Replace pieces of a note's text, append to it or to a section, or replace it all |
| `organize_note` | Move a note between notebooks, set its tags and icon |
| `reorder_notebook` | The manual order of a notebook's notes |
| `rename_note` | Rename a note and update the links to it |
| `delete_note` | Delete a note, keeping a copy in `.trash` |

`daily_note` accepts a calendar date such as `2026-11-20`, `today`, `yesterday`, `tomorrow`, `fri` or `+3d`.

MCP 0.3 follows Supstack 0.51: task and agenda tools were removed. Use `edit_note` to update Markdown checklists (`- [ ]` and `- [x]`). Existing `.supstack/tasks.jsonl` files are left untouched.

## Good to know

- **Sync.** The server never runs git. Changes it makes go out with the app's next sync.
- **Concurrent changes.** The server stages complete files before publishing them. It refuses to overwrite a file at a new path and checks existing contents again before replacing them. If the tool reports a conflict, re-read the affected files before retrying. The check and replacement are separate filesystem operations; rename with link updates and delete to trash can change more than one file and have no rollback.
- **Filesystem.** Publishing to a new path without overwriting requires hard-link support in the vault filesystem (for example, NTFS, APFS or ext4).
- **A note open in the app.** Finish editing the same note (Done) before asking the server to change it. If the editor has noticed a disk change when it saves unsaved typing, it keeps the disk version in a conflict copy. An edit it has not noticed can still be overwritten.
- **Android.** The server needs the vault as a folder on the computer it runs on, so it works with the desktop vault, or a clone of the vault's git repository.
- **Pins and saved views** that point at a renamed note are not updated: they are kept in the app's settings, which the server does not touch.
- Note tools skip hidden folders.

## Develop

```bash
npm install
```

```bash
npm test
```

`src/core/` holds the parts shared with the app (`web/src/js/core/`), including frontmatter, links, search ranking, date formatting and checklist counts. `src/vault.js` is the vault on disk, `src/server.js` the tools.

## License

MIT
