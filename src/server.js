/* The MCP server: the vault's notes and notebooks as tools. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Vault, VaultError } from "./vault.js";

export const VERSION = "0.4.1";

const INSTRUCTIONS = `This server reads and changes a Supstack 0.53+ vault of Markdown notes and notebook folders.

- Each notebook is a folder, including empty and nested folders. Use its vault-relative path, e.g. Projects/Launch. A note belongs to its containing folder or the vault root. An optional index.md describes the notebook.
- Prefer exact paths when referring to notes: titles can repeat across notebooks. Link notes with [[Note name]] or [[/Projects/Launch/Note]] to disambiguate; embed with ![[Note name]] or ![[Note name#Heading]]. Don't start a note with an H1 that repeats its name.
- Use Markdown boxes (- [ ] and - [x]) for checklists within notes, and edit_note to change them.
- Daily notes are named YYYY-MM-DD and can be opened separately with daily_note.
- Call vault_info first to see today's date, the top-level notebooks and the tags.
- If vault_info reports legacy_layout_detected, inspect the layout and use Supstack's folder migration for older vaults. This server does not migrate them.
- Deleted notes go to the vault's .trash. The app syncs the vault with git itself; this server never runs git.`;

const noteRef = z.string().min(1).describe("An exact vault-relative Markdown path or a unique title");
const notebookRef = z.string().min(1).describe("A vault-relative folder path, e.g. Projects/Launch");

export function createServer(root, { readOnly = false } = {}) {
  const vault = new Vault(root, { readOnly });
  const server = new McpServer({ name: "supstack", version: VERSION }, { instructions: INSTRUCTIONS });
  let queued = Promise.resolve();

  const json = (v) => ({ content: [{ type: "text", text: JSON.stringify(v, null, 2) }] });
  /** A tool: the vault is looked at again before every call, and a VaultError is an answer, not a crash. */
  const tool = (name, title, description, shape, fn, { write = false, destructive = false, creates = false } = {}) => {
    if (write && readOnly) return;
    server.registerTool(name, {
      title, description, inputSchema: shape,
      annotations: { readOnlyHint: !write && !(creates && !readOnly), destructiveHint: destructive, idempotentHint: !write, openWorldHint: false },
    }, (args) => {
      // Keep refresh and the tool action together when callers send parallel requests.
      const result = queued.then(async () => {
        try {
          await vault.refresh();
          const out = await fn(args);
          return out?.content ? out : json(out);
        } catch (e) {
          if (e instanceof VaultError) return { isError: true, content: [{ type: "text", text: e.message }] };
          throw e;
        }
      });
      queued = result.catch(() => {});
      return result;
    });
  };

  /* ---------- reading */
  tool("vault_info", "Vault overview", "Today's date, how many notes there are, the top-level notebooks and notes, and the tags. A good first call.",
    {}, () => vault.info());

  tool("list_notes", "List a notebook", "List notes and notebook folders (including empty ones). Each entry has a kind and a vault-relative path; notebooks also report the path to their description, if present.", {
    notebook: notebookRef.optional().describe("The notebook's folder path; omit for the vault root"),
    depth: z.number().int().min(1).max(10).default(1).describe("How many levels to go down"),
    sort: z.enum(["name", "modified", "created"]).default("name"),
    limit: z.number().int().min(1).max(1000).default(200),
  }, (a) => vault.list(a));

  tool("read_note", "Read a note", "A note's full Markdown (with frontmatter), its containing notebook, incoming note paths and checklist counts. To read a notebook description, pass its index.md path.",
    { note: noteRef }, ({ note }) => {
      const { meta, text } = vault.read(note);
      return { content: [{ type: "text", text: JSON.stringify(meta, null, 2) }, { type: "text", text }] };
    });

  tool("search_notes", "Search notes", "Find notes that have every word of the query in their name or text. +tag and -tag in the query require or exclude a tag. Notes with the words in their title come first, then in a heading, then the rest.", {
    query: z.string().min(1).describe("Words to find, with optional +tag / -tag filters, e.g. \"invoice +work -archive\""),
    notebook: notebookRef.optional().describe("Search only inside this folder, through every level, including its description"),
    limit: z.number().int().min(1).max(200).default(30),
  }, (a) => vault.search(a));

  /* ---------- writing */
  tool("create_note", "Create a note", "Create a Markdown note in an existing notebook folder or in the vault root. Names may repeat in different folders.", z.strictObject({
    title: z.string().min(1).describe("The note's name; the characters \\ / : * ? \" < > | # ^ [ ] are replaced with spaces"),
    body: z.string().default("").describe("The note's Markdown text, without frontmatter and without an H1 that repeats the title"),
    notebook: notebookRef.optional().describe("The destination folder; omit for the vault root"),
    tags: z.array(z.string()).default([]).describe("Tags, without #"),
  }), (a) => vault.create(a), { write: true });

  tool("create_notebook", "Create a notebook folder", "Create a folder in the vault root or in an existing notebook. An optional description goes in index.md; an empty notebook is kept in Git with .gitkeep.", z.strictObject({
    title: z.string().min(1).describe("Name of the new folder"),
    parent: notebookRef.optional().describe("Existing parent folder; omit for the vault root"),
    body: z.string().optional().describe("Markdown for the optional description"),
  }), (a) => vault.createNotebook(a), { write: true });

  tool("edit_note", "Edit a note's text", "Change a note's Markdown, including checklist boxes: replace exact pieces of it, append to its end or to the end of a section, or replace the whole text. Frontmatter is kept; use organize_note for tags and moves.", {
    note: noteRef,
    replace: z.array(z.object({
      old: z.string().min(1).describe("Text exactly as it is in the note"),
      new: z.string().describe("What to put in its place"),
      all: z.boolean().default(false).describe("Replace every occurrence; otherwise the text must occur once"),
    })).optional().describe("Pieces of text to replace, applied in order"),
    append: z.string().optional().describe("Markdown to add at the end of the note, or of the section named in heading"),
    heading: z.string().optional().describe("With append: the heading whose section gets the text, e.g. \"Log\""),
    body: z.string().optional().describe("New text for the whole note (everything after the frontmatter). Prefer replace or append for small changes"),
  }, (a) => vault.edit(a), { write: true, destructive: true });

  tool("organize_note", "Move and tag a note", "Move a note on disk and update affected wikilinks, or set its tags.", z.strictObject({
    note: noteRef,
    notebook: notebookRef.nullable().optional().describe("Destination folder; null means the vault root; omit to keep the current location"),
    tags: z.array(z.string()).optional().describe("The full new list of tags"),
    add_tags: z.array(z.string()).optional(),
    remove_tags: z.array(z.string()).optional(),
  }), (a) => vault.organize(a), { write: true });

  tool("organize_notebook", "Move or rename a notebook folder", "Move or rename the entire folder and update affected wikilinks. Preview affected paths before changing them.", z.strictObject({
    notebook: notebookRef,
    parent: notebookRef.nullable().optional().describe("New parent folder; null means the vault root; omit to keep the current parent"),
    title: z.string().min(1).optional().describe("New folder name; omit to keep the current name"),
  }), (a) => vault.organizeNotebook(a), { write: true, destructive: true });

  tool("rename_note", "Rename a note", "Rename a note and update affected wikilinks. Use organize_notebook to rename a folder.", {
    note: noteRef,
    title: z.string().min(1).describe("The new name"),
  }, (a) => vault.rename(a), { write: true });

  tool("convert_notebook_description", "Convert a notebook description to a note", "Rename the notebook's index.md to a regular note in the same folder, preserving its frontmatter and updating affected wikilinks. Preview the destination before applying.", z.strictObject({
    notebook: notebookRef,
    title: z.string().min(1).optional().describe("The new note title; defaults to the folder name"),
  }), (a) => vault.convertNotebookDescription(a), { write: true, destructive: true });

  tool("delete_note", "Delete a note", "Delete a Markdown file; a copy is kept in the vault's .trash folder. Deleting a description leaves the notebook folder in place. Ask the user before deleting.",
    { note: noteRef }, (a) => vault.remove(a), { write: true, destructive: true });

  tool("daily_note", "Open a daily note", "The daily note of a day (today by default): created empty if it is not there, then returned like read_note. Use edit_note to change its text.", {
    date: z.string().optional().describe("The day (default: today): 2026-11-20, today, yesterday, tomorrow, fri, +3d"),
    create: z.boolean().default(true).describe("Create the note when it does not exist"),
  }, async ({ date, create }) => {
    const p = await vault.daily(date, { create: create && !readOnly });
    if (!p) return { content: [{ type: "text", text: "There is no daily note for that day." }] };
    const { meta, text } = vault.read(p);
    return { content: [{ type: "text", text: JSON.stringify(meta, null, 2) }, { type: "text", text: text || "(the note is empty)" }] };
  }, { creates: true });

  return { server, vault };
}
