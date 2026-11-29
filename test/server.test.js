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
  await put("cards/Work.md", "---\nchild_order:\n  - \"[[Report]]\"\n  - \"[[Budget]]\"\nicon: briefcase\n---\nEverything about work.\n");
  await put("cards/Budget.md", "---\nparents:\n  - \"[[Work]]\"\ntags:\n  - money\n---\nNumbers for 2026. See [[Report]].\n");
  await put("cards/Report.md", "---\nid: nreport\nparents:\n  - \"[[Work]]\"\ntags: [project]\n---\n## Plan\n- [x] outline\n- [ ] draft\n- [/] legacy marker\n\n```\n- [ ] example in code\n```\n");
  await put(tasksPath, legacyTasks);
  await put("cards/Personal.md", "Home things. #home\n");
  await put("cards/Recipes.md", "---\nparents:\n  - \"[[Personal]]\"\n  - \"[[Work]]\"\n---\nPancakes: flour, milk, eggs.\n");
  await put(".supstack/settings.json", "{}");
  await put(".trash/Old.md", "should not be seen");
  await put("attachments/pic.png", "x");
  client = await connect(root);
});
after(async () => { await client.close(); await fs.rm(root, { recursive: true, force: true }); });

test("the tools are listed, and --read-only leaves out those that change the vault", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.deepEqual(names.sort(), ["create_note", "daily_note", "delete_note", "edit_note", "list_notes", "organize_note", "read_note", "rename_note", "reorder_notebook", "search_notes", "vault_info"]);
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
  assert.equal(data.notebooks, 2);
  assert.deepEqual(data.top_level, ["Personal (1)", "Work (3)"]);
  assert.ok(data.tags.includes("#home (1)"));
  assert.equal(data.today.slice(0, 10), iso());
  assert.equal(data.tasks, undefined);
  assert.equal(data.task_migration_required, undefined);
});

test("list_notes follows the notebook's manual order and goes down levels", async () => {
  const { data } = await call("list_notes", { notebook: "work" });
  assert.deepEqual(data.notes.map((n) => n.name), ["Report", "Budget", "Recipes"]);
  const deep = await call("list_notes", { depth: 2 });
  assert.deepEqual(deep.data.notes.map((n) => `${n.level} ${n.name}`), ["1 Personal", "2 Recipes", "1 Work", "2 Report", "2 Budget"]);
});

test("read_note gives the text and what is around the note", async () => {
  const { data, text } = await call("read_note", { note: "[[Report]]" });
  assert.deepEqual(data.notebooks, ["Work"]);
  assert.deepEqual(data.linked_from, ["Budget"]);
  assert.equal(data.tasks, undefined);
  assert.deepEqual(data.checklist, { total: 2, done: 1 });
  assert.equal(text, await file("cards/Report.md"));
  const missing = await call("read_note", { note: "Repor" });
  assert.ok(missing.error);
  assert.match(missing.data, /Similar names: Report/);
});

test("search_notes ranks titles first and filters by tag and notebook", async () => {
  assert.deepEqual((await call("search_notes", { query: "report" })).data.notes.map((n) => n.name).slice(0, 1), ["Report"]);
  assert.deepEqual((await call("search_notes", { query: "+money" })).data.notes.map((n) => n.name), ["Budget"]);
  assert.deepEqual((await call("search_notes", { query: "flour", notebook: "Personal" })).data.notes.map((n) => n.name), ["Recipes"]);
  assert.equal((await call("search_notes", { query: "flour -nothing zzz" })).data.found, 0);
});

test("daily_note resolves calendar days without the agenda", async () => {
  const date = iso(1);
  const created = await call("daily_note", { date: "tomorrow" });
  assert.equal(created.data.path, `daily notes/${date}.md`);
  assert.equal((await call("daily_note", { date, create: false })).data.path, created.data.path);
  assert.equal((await call("daily_note", { date: "2026-02-30" })).error, true);
});

test("create_note writes the frontmatter the app writes and refuses a taken name", async () => {
  const { data } = await call("create_note", { title: "Ideas: 2026?", body: "First idea.", notebooks: ["Work"], tags: ["#brain storm"], icon: "lightbulb" });
  assert.equal(data.path, "cards/Ideas 2026.md");
  assert.equal(await file("cards/Ideas 2026.md"), "---\nparents:\n  - \"[[Work]]\"\ntags:\n  - brain-storm\nicon: lightbulb\n---\nFirst idea.\n");
  const again = await call("create_note", { title: "ideas 2026" });
  assert.ok(again.error);
  const plain = await call("create_note", { title: "Loose note" });
  assert.equal(await file(plain.data.path), "");
});

test("create_note applies the notebook's template", async () => {
  await put("cards/Meeting template.md", "---\nid: ntemplate\ntags:\n  - meeting\nchild_order: []\n---\n# {{title}}\nDate: {{date}}\n");
  await call("organize_note", { note: "Meeting template", notebooks: [] });
  await put("cards/Meetings.md", "---\nchild_template: \"[[Meeting template]]\"\n---\n");
  const { data } = await call("create_note", { title: "Kickoff", notebooks: ["Meetings"], body: "Agenda" });
  assert.equal(data.template, "Meeting template");
  assert.equal(await file("cards/Kickoff.md"), `---\nparents:\n  - "[[Meetings]]"\ntags:\n  - meeting\n---\n# Kickoff\nDate: ${iso()}\n\nAgenda\n`);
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

test("organize_note moves a note, refuses a circle and sets tags", async () => {
  let r = await call("organize_note", { note: "Recipes", remove_from: ["Work"], add_tags: ["food"], icon: "utensils" });
  assert.deepEqual(r.data.notebooks, ["Personal"]);
  assert.equal(await file("cards/Recipes.md"), "---\nparents:\n  - \"[[Personal]]\"\ntags:\n  - food\nicon: utensils\n---\nPancakes: flour, milk, eggs.\n");
  r = await call("organize_note", { note: "Work", add_to: ["Budget"] });
  assert.ok(r.error);
  assert.match(r.data, /inside/);
  r = await call("organize_note", { note: "Recipes", notebooks: [], remove_tags: ["food"], icon: "" });
  assert.equal(await file("cards/Recipes.md"), "Pancakes: flour, milk, eggs.\n");
  await call("organize_note", { note: "Recipes", notebooks: ["Personal"] });
});

test("reorder_notebook writes child_order", async () => {
  const { data } = await call("reorder_notebook", { notebook: "Work", order: ["Budget"] });
  assert.deepEqual(data.order.slice(0, 2), ["Budget", "Report"]);
  assert.match(await file("cards/Work.md"), /child_order:\n {2}- "\[\[Budget\]\]"\n {2}- "\[\[Report\]\]"/);
  assert.ok((await call("reorder_notebook", { notebook: "Work", order: ["Personal"] })).error);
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

test("rename_note updates links and the notebooks lists", async () => {
  const { data } = await call("rename_note", { note: "Work", title: "Job" });
  assert.equal(data.path, "cards/Job.md");
  assert.ok(data.links_updated_in.includes("Budget"));
  assert.equal(await exists("cards/Work.md"), false);
  assert.match(await file("cards/Budget.md"), /parents:\n {2}- "\[\[Job\]\]"/);
  assert.deepEqual((await call("list_notes", { notebook: "Job" })).data.notes.map((n) => n.name).slice(0, 2), ["Budget", "Report"]);
  assert.ok((await call("rename_note", { note: "Job", title: "budget" })).error);
});

test("delete_note keeps a copy in .trash and leaves the notes inside", async () => {
  const before = await file("cards/Personal.md");
  const { data } = await call("delete_note", { note: "Personal" });
  assert.equal(data.copy, ".trash/Personal.md");
  assert.equal(await file(".trash/Personal.md"), before);
  assert.equal(await exists("cards/Personal.md"), false);
  assert.deepEqual(data.notes_that_were_inside_now_without_it, ["Recipes"]);
  assert.ok((await call("vault_info")).data.top_level.includes("Recipes"));
});

test("a change made outside the server is seen on the next call", async () => {
  await put("cards/From the app.md", "Written by Supstack. #fresh\n");
  assert.deepEqual((await call("search_notes", { query: "+fresh" })).data.notes.map((n) => n.name), ["From the app"]);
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
  await put("cards/Concurrent create.md", "App note\n");
  await put("daily notes/2031-02-03.md", "App daily note\n");
  await assert.rejects(vault.create({ title: "Concurrent create", body: "MCP note" }), /already exists/);
  await assert.rejects(vault.daily("2031-02-03"), /already exists/);
  assert.equal(await file("cards/Concurrent create.md"), "App note\n");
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
