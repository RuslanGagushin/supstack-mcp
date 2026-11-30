/* The server end to end: an MCP client calls the tools on a small vault in a temporary folder. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { insertBlock, Vault } from "../src/vault.js";

const pad = (n) => String(n).padStart(2, "0");
const iso = (offset = 0) => { const d = new Date(); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

let root, client;
const file = (p) => fs.readFile(path.join(root, p), "utf8");
const put = async (p, text) => { await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true }); await fs.writeFile(path.join(root, p), text); };
const exists = (p) => fs.access(path.join(root, p)).then(() => true, () => false);
const tasksPath = ".supstack/tasks.jsonl";
const legacyTasks = '{"id":"treport","title":"Write the report","state":" ","note":"nreport"}\n';
async function connect(dir, opts) {
  const { server } = createServer(dir, opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}
/** Call a tool; the first block parsed as JSON when it is JSON, and the text of the second block. */
async function call(name, args = {}, c = client) {
  const r = await c.callTool({ name, arguments: args });
  const first = r.content[0].text;
  let data = first;
  try { data = JSON.parse(first); } catch { /* plain text */ }
  return { data, text: r.content[1]?.text, error: !!r.isError };
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "supstack-mcp-"));
  await put("Work/index.md", "Everything about work.\n");
  await put("Work/Budget.md", "---\ntags:\n  - money\n---\nNumbers for 2026. See [[Report]].\n");
  await put("Work/Report.md", "---\nid: nreport\ntags: [project]\n---\n## Plan\n- [x] outline\n- [ ] draft\n- [/] legacy marker\n\n```\n- [ ] example in code\n```\n");
  await put(tasksPath, legacyTasks);
  await put("Personal/INDEX.md", "Home things. #home\n");
  await put("Personal/Recipes.md", "Pancakes: flour, milk, eggs.\n");
  await fs.mkdir(path.join(root, "Work", "Empty"));
  await put(".supstack/settings.json", "{}");
  await put(".trash/Old.md", "should not be seen");
  await put("attachments/pic.png", "x");
  await put("attachments/sub/Ignored.md", "Not a card");
  client = await connect(root);
});
after(async () => { await client.close(); await fs.rm(root, { recursive: true, force: true }); });

test("the tools are listed, and --read-only leaves out those that change the vault", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.deepEqual(names.sort(), ["convert_notebook_description", "create_note", "create_notebook", "daily_note", "delete_note", "edit_note", "list_notes", "organize_note", "organize_notebook", "read_note", "rename_note", "search_notes", "vault_info"]);
  const ro = await connect(root, { readOnly: true });
  const roNames = (await ro.listTools()).tools.map((t) => t.name);
  assert.deepEqual(roNames.sort(), ["daily_note", "list_notes", "read_note", "search_notes", "vault_info"]);
  const d = await call("daily_note", { date: "2031-01-01" }, ro);
  assert.match(d.data, /no daily note/);
  assert.equal(await exists("daily notes/2031-01-01.md"), false);
  await ro.close();
});

test("vault_info counts notes and skips hidden folders and the legacy task store", async () => {
  const { data } = await call("vault_info");
  assert.equal(data.notes, 5);
  assert.equal(data.notebooks, 3);
  assert.deepEqual(data.top_level, ["Personal", "Work"]);
  assert.equal(data.legacy_layout_detected, undefined);
  assert.ok(data.tags.includes("#home (1)"));
  assert.equal(data.today.slice(0, 10), iso());
  assert.equal(data.tasks, undefined);
  assert.equal(data.task_migration_required, undefined);
});

test("list_notes enumerates nested and empty folders without repeating descriptions", async () => {
  const { data } = await call("list_notes", { notebook: "work" });
  assert.deepEqual(data.notes.map((n) => [n.kind, n.path]), [["note", "Work/Budget.md"], ["notebook", "Work/Empty"], ["note", "Work/Report.md"]]);
  assert.equal(data.notes[1].description_path, null);
  const deep = await call("list_notes", { depth: 2 });
  assert.equal(deep.data.notes[0].description_path, "Personal/INDEX.md");
  assert.deepEqual(deep.data.notes.map((n) => `${n.level} ${n.name}`), ["1 Personal", "2 Recipes", "1 Work", "2 Budget", "2 Empty", "2 Report"]);
  assert.deepEqual((await call("list_notes", { notebook: "Work/Empty" })).data.notes, []);
});

test("read_note gives the text and what is around the note", async () => {
  const { data, text } = await call("read_note", { note: "[[Report]]" });
  assert.equal(data.notebook, "Work");
  assert.deepEqual(data.linked_from, ["Work/Budget.md"]);
  assert.equal(data.tasks, undefined);
  assert.deepEqual(data.checklist, { total: 2, done: 1 });
  assert.equal(text, await file("Work/Report.md"));
  assert.equal((await call("read_note", { note: "Personal/INDEX.md" })).data.name, "Personal");
  const missing = await call("read_note", { note: "Repor" });
  assert.ok(missing.error);
  assert.match(missing.data, /Similar names: Report/);
});

test("search_notes ranks titles first and filters by tag and notebook", async () => {
  assert.deepEqual((await call("search_notes", { query: "report" })).data.notes.map((n) => n.name).slice(0, 1), ["Report"]);
  assert.deepEqual((await call("search_notes", { query: "+money" })).data.notes.map((n) => n.name), ["Budget"]);
  assert.deepEqual((await call("search_notes", { query: "flour", notebook: "Personal" })).data.notes.map((n) => n.name), ["Recipes"]);
  assert.equal((await call("search_notes", { query: "Everything", notebook: "Work" })).data.notes[0].path, "Work/index.md");
  assert.equal((await call("search_notes", { query: "flour -nothing zzz" })).data.found, 0);
});

test("daily_note resolves calendar days without the agenda", async () => {
  const date = iso(1);
  const created = await call("daily_note", { date: "tomorrow" });
  assert.equal(created.data.path, `daily notes/${date}.md`);
  assert.equal((await call("daily_note", { date, create: false })).data.path, created.data.path);
  assert.equal((await call("daily_note", { date: "2026-02-30" })).error, true);
});

test("create_note uses a single folder, allows duplicate titles across folders and rejects legacy arguments", async () => {
  const { data } = await call("create_note", { title: "Ideas: 2026?", body: "First idea.", notebook: "Work", tags: ["#brain storm"] });
  assert.equal(data.path, "Work/Ideas 2026.md");
  assert.equal(await file("Work/Ideas 2026.md"), "---\ntags:\n  - brain-storm\n---\nFirst idea.\n");
  const again = await call("create_note", { title: "ideas 2026", notebook: "Work" });
  assert.ok(again.error);
  assert.equal((await call("create_note", { title: "Ideas 2026" })).data.path, "Ideas 2026.md");
  assert.match((await call("read_note", { note: "Ideas 2026" })).data, /Ambiguous/);
  assert.equal((await call("read_note", { note: "/Ideas 2026.md" })).data.notebook, null);
  assert.ok((await call("create_note", { title: "Old call", notebooks: ["Work"] })).error);
  assert.ok((await call("create_note", { title: "index", notebook: "Work" })).error);
});

test("create_notebook creates a folder with a description or a Git marker", async () => {
  const { data } = await call("create_notebook", { title: "Meetings", parent: "Work", body: "Team meetings" });
  assert.equal(data.description_path, "Work/Meetings/index.md");
  assert.equal(await file(data.description_path), "Team meetings\n");
  assert.equal(await exists("Work/Meetings/.gitkeep"), false);
  const empty = await call("create_notebook", { title: "Inbox" });
  assert.equal(empty.data.description_path, null);
  assert.equal(await file("Inbox/.gitkeep"), "");
  assert.ok((await call("create_notebook", { title: "Attachments" })).error);
  assert.ok((await call("create_notebook", { title: "Meetings", parent: "Work" })).error);
});

test("edit_note replaces, appends under a heading and keeps the frontmatter", async () => {
  await put("cards/Edit me.md", "---\ntags:\n  - x\n---\nIntro\n\n## Log\n- one\n\n## Later\nlast\n");
  let r = await call("edit_note", { note: "Edit me", replace: [{ old: "Intro", new: "Hello" }], append: "- two", heading: "log" });
  assert.equal(r.error, false);
  assert.equal(await file("cards/Edit me.md"), "---\ntags:\n  - x\n---\nHello\n\n## Log\n- one\n- two\n\n## Later\nlast\n");
  r = await call("edit_note", { note: "Edit me", append: "the end" });
  assert.ok((await file("cards/Edit me.md")).endsWith("last\nthe end\n"));
  r = await call("edit_note", { note: "Edit me", replace: [{ old: "nowhere", new: "x" }] });
  assert.ok(r.error);
  r = await call("edit_note", { note: "Edit me", replace: [{ old: "e", new: "x" }] });
  assert.match(r.data, /occurs \d+ times/);
  r = await call("edit_note", { note: "Edit me", body: "New text\n" });
  assert.equal(await file("cards/Edit me.md"), "---\ntags:\n  - x\n---\nNew text\n");
});

test("insertBlock adds to the last section and to an empty text", () => {
  assert.equal(insertBlock("", "- a"), "- a\n");
  assert.equal(insertBlock("x", "- a"), "x\n- a\n");
  assert.equal(insertBlock("## A\none", "two", "A"), "## A\none\ntwo\n");
  assert.equal(insertBlock("## A\none\n\n\n", "two", "A"), "## A\none\ntwo\n\n\n");
  assert.equal(insertBlock("## A\r\none\r\n## B\r\n", "two", "A"), "## A\r\none\r\ntwo\r\n## B\r\n");
  assert.throws(() => insertBlock("text", "two", "Nope"), /No heading/);
});

test("organize_note moves the file, updates wikilinks, sets tags and keeps the emptied folder", async () => {
  await put("Work/Empty/Recipes.md", "Pancakes.\n");
  await put("Guide.md", "![[Work/Empty/Recipes#Pancakes|Recipe]]\n");
  let r = await call("organize_note", { note: "Work/Empty/Recipes.md", notebook: null, add_tags: ["food"] });
  assert.equal(r.data.notebook, null);
  assert.equal(await file("Recipes.md"), "---\ntags:\n  - food\n---\nPancakes.\n");
  assert.equal(await exists("Work/Empty/Recipes.md"), false);
  assert.equal(await file("Work/Empty/.gitkeep"), "");
  assert.equal(await file("Guide.md"), "![[/Recipes#Pancakes|Recipe]]\n");
  r = await call("organize_note", { note: "Recipes.md", notebook: "Personal" });
  assert.ok(r.error);
  assert.match(r.data, /already exists/);
  assert.equal(await file("Personal/Recipes.md"), "Pancakes: flour, milk, eggs.\n");
});

test("organize_notebook moves a tree, updates descriptions and rejects a cycle", async () => {
  await put("Guide.md", "[[Work]] [[Work/Report.md#Plan]]\n");
  assert.ok((await call("organize_notebook", { notebook: "Work", parent: "Work/Meetings" })).error);
  const { data } = await call("organize_notebook", { notebook: "Work", parent: "Inbox", title: "Job" });
  assert.equal(data.path, "Inbox/Job");
  assert.ok(await exists("Inbox/Job/Empty/.gitkeep"));
  assert.ok(await exists("Inbox/Job/Meetings/index.md"));
  assert.equal(await exists("Work"), false);
  assert.equal(await file("Guide.md"), "[[Job]] [[Inbox/Job/Report.md#Plan]]\n");
  assert.deepEqual((await call("read_note", { note: "Inbox/Job/index.md" })).data.linked_from, ["Guide.md"]);
});

test("parallel checklist edits preserve CRLF, frontmatter and the legacy task store", async () => {
  const raw = "---\r\n# Keep this comment\r\ntags: [windows]\r\n---\r\n- [ ] One\r\n- [ ] Two\r\n";
  await put("cards/Crlf.md", raw);
  const results = await Promise.all(["One", "Two"].map((item) =>
    call("edit_note", { note: "Crlf", replace: [{ old: `- [ ] ${item}`, new: `- [x] ${item}` }] })));
  assert.deepEqual(results.filter((result) => result.error), []);
  assert.equal(await file("cards/Crlf.md"), raw.replaceAll("[ ]", "[x]"));
  assert.deepEqual((await call("read_note", { note: "Crlf" })).data.checklist, { total: 2, done: 2 });
  assert.equal(await file(tasksPath), legacyTasks);
});

test("rename_note preserves wikilinks even when the new title exists elsewhere", async () => {
  await put("Personal/New report.md", "A different report\n");
  assert.ok((await call("rename_note", { note: "Report", title: "budget" })).error);
  const { data } = await call("rename_note", { note: "Report", title: "New report" });
  assert.equal(data.path, "Inbox/Job/New report.md");
  assert.ok(data.links_updated_in.includes("Inbox/Job/Budget.md"));
  assert.equal(await exists("Inbox/Job/Report.md"), false);
  assert.match(await file("Inbox/Job/Budget.md"), /\[\[New report\]\]/);
  assert.match(await file("Guide.md"), /\[\[Inbox\/Job\/New report.md#Plan\]\]/);
});

test("delete_note can trash a notebook description without deleting its folder", async () => {
  const before = await file("Personal/INDEX.md");
  const { data } = await call("delete_note", { note: "Personal/INDEX.md" });
  assert.equal(data.copy, ".trash/INDEX.md");
  assert.equal(await file(data.copy), before);
  assert.equal(await exists("Personal/INDEX.md"), false);
  assert.ok(await exists("Personal/Recipes.md"));
  assert.ok((await call("vault_info")).data.top_level.includes("Personal"));
});

test("a change made outside the server is seen on the next call", async () => {
  await put("cards/From the app.md", "Written by Supstack. #fresh\n");
  assert.deepEqual((await call("search_notes", { query: "+fresh" })).data.notes.map((n) => n.name), ["From the app"]);
});

test("convert_notebook_description keeps the folder, raw content and incoming links", async () => {
  const notebook = "Inbox/Job/Handbook";
  const from = `${notebook}/INDEX.md`;
  const dest = `${notebook}/Handbook.md`;
  const raw = "\uFEFF---\r\n# Preserve this comment\r\ncustom: value\r\n---\r\n## Plan\r\n";
  await put(from, raw);
  await put(`${notebook}/Child.md`, "See [[Handbook]].");
  await put("Reader.md", `![[/${from}#Plan|the plan]]`);
  await put(dest, "Existing note.");

  const convert = (args = {}) => call("convert_notebook_description", { notebook, ...args });
  assert.match((await convert()).data, /already exists/);
  assert.match((await convert({ title: "index" })).data, /reserved/);
  assert.equal(await file(from), raw);
  assert.equal(await file(dest), "Existing note.");
  assert.equal(await file("Reader.md"), `![[/${from}#Plan|the plan]]`);
  await fs.unlink(path.join(root, dest));

  const result = await convert();
  assert.equal(result.error, false, String(result.data));
  assert.deepEqual(result.data, { notebook, from, path: dest, links_updated_in: ["Reader.md"] });
  assert.equal(await file(dest), raw);
  assert.equal(await exists(from), false);
  assert.equal(await file(`${notebook}/Child.md`), "See [[Handbook]].");
  assert.equal(await file("Reader.md"), `![[/${dest}#Plan|the plan]]`);
  const tree = (await call("list_notes", { notebook: "Inbox/Job", depth: 2 })).data.notes;
  assert.equal(tree.find((entry) => entry.path === notebook).description_path, null);
  assert.ok(tree.some((entry) => entry.path === dest && entry.kind === "note"));
  assert.match((await convert()).data, /has no description/);
});

test("legacy layout is reported without letting old frontmatter change the folder hierarchy", async () => {
  const raw = "---\nparents: ['[[Inbox]]']\n---\nLegacy text.\n";
  await put("cards/Legacy.md", raw);
  assert.equal((await call("vault_info")).data.legacy_layout_detected, true);
  assert.equal((await call("read_note", { note: "cards/Legacy.md" })).data.notebook, "cards");
  assert.equal((await call("search_notes", { query: "Legacy text", notebook: "Inbox" })).data.found, 0);
  assert.equal(await file("cards/Legacy.md"), raw);
});

test("a note changed on disk after refresh is not overwritten or recreated", async () => {
  const rel = "cards/Concurrent edit.md";
  await put(rel, "Original\n");
  const vault = await new Vault(root).refresh();
  await put(rel, "App edit\n");
  await assert.rejects(vault.edit({ note: "Concurrent edit", append: "MCP edit" }), /changed on disk/);
  await assert.rejects(vault.organize({ note: "Concurrent edit", add_tags: ["mcp"] }), /changed on disk/);
  assert.equal(await file(rel), "App edit\n");
  await fs.unlink(path.join(root, rel));
  await assert.rejects(vault.edit({ note: "Concurrent edit", append: "MCP edit" }), /changed on disk/);
  assert.equal(await exists(rel), false);
  assert.ok(!(await fs.readdir(path.join(root, "cards"))).some((name) => name.endsWith(".tmp")));
});

test("a note or daily note created after refresh is not overwritten", async () => {
  const vault = await new Vault(root).refresh();
  await put("Concurrent create.md", "App note\n");
  await put("daily notes/2031-02-03.md", "App daily note\n");
  await assert.rejects(vault.create({ title: "Concurrent create", body: "MCP note" }), /already exists/);
  await assert.rejects(vault.daily("2031-02-03"), /already exists/);
  assert.equal(await file("Concurrent create.md"), "App note\n");
  assert.equal(await file("daily notes/2031-02-03.md"), "App daily note\n");
});

test("rename and delete refuse stale note snapshots", async () => {
  const source = "cards/Concurrent rename.md", backlink = "cards/Concurrent backlink.md";
  await put(source, "Original\n");
  await put(backlink, "See [[Concurrent rename]].\n");
  const vault = await new Vault(root).refresh();
  await put(backlink, "App edit: [[Concurrent rename]].\n");
  await assert.rejects(vault.rename({ note: "Concurrent rename", title: "New name" }), /Concurrent backlink\.md changed on disk/);
  assert.equal(await file(source), "Original\n");
  assert.equal(await exists("cards/New name.md"), false);
  await put(source, "App edit\n");
  await assert.rejects(vault.remove({ note: "Concurrent rename" }), /Concurrent rename\.md changed on disk/);
  assert.equal(await file(source), "App edit\n");
  assert.equal(await exists(".trash/Concurrent rename.md"), false);
});

test("case-only rename preserves a note's BOM and updates its self-link", async () => {
  await put("cards/Mixed Case.md", "\uFEFFSee [[Mixed Case]].\n");
  const { data, error } = await call("rename_note", { note: "Mixed Case", title: "Mixed case" });
  assert.equal(error, false, String(data));
  assert.equal(await file(data.path), "\uFEFFSee [[Mixed case]].\n");
  const names = await fs.readdir(path.join(root, "cards"));
  assert.ok(names.includes("Mixed case.md"));
  assert.ok(!names.includes("Mixed Case.md"));
});
