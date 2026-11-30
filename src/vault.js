/* A Supstack vault on disk: its notes, the notebooks they sit in, and the changes the app itself makes
   to them (create, edit, move, rename, delete to .trash). Every call looks at the folder again first, so changes
   made in the app or by sync are seen; the app in turn picks up what is written here. */
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  baseName, cleanTag, composeNote, dirName, extractLinkpath, fileName, fmInner, headingsText, isIndexNote,
  matchRank, norm, noteLinks, noteTags, parseQuery, parseYaml, plainText, sanitizeTitle, splitNote, toStringList,
} from "./core/frontmatter.js";
import { noteChecklist } from "./core/checklist.js";
import { formatMoment, parseDay } from "./core/dates.js";

export const DAILY = "daily notes";

/** An error to show to the caller as it is: a note not found, a name taken, a change the vault's rules don't allow. */
export class VaultError extends Error {}

const key = (name) => name.normalize("NFC").toLowerCase();
const isMd = (p) => /\.md$/i.test(p);
const join = (dir, file) => dir ? `${dir}/${file}` : file;
const indexPaths = (paths) => {
  const names = new Map();
  for (const p of paths) {
    const k = key(baseName(p));
    (names.get(k) || names.set(k, []).get(k)).push(p);
  }
  return names;
};
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Put `block` at the end of the text, or at the end of the section under the heading `heading`. */
export function insertBlock(raw, block, heading) {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const add = block.replace(/\r?\n/g, eol).replace(/\s+$/, "");
  if (!heading) return raw + (raw && !/\n$/.test(raw) ? eol : "") + add + eol;
  const lines = raw.split("\n");
  const want = norm(heading.replace(/^#+\s*/, "").trim());
  let at = -1, level = 0, end = lines.length, inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i].replace(/\r$/, "");
    if (/^\s*(```|~~~)/.test(L)) { inCode = !inCode; continue; }
    if (inCode) continue;
    const m = /^(#{1,6})[ \t]+(.*)$/.exec(L);
    if (!m) continue;
    if (at < 0) { if (norm(m[2].trim()) === want) { at = i; level = m[1].length; } }
    else if (m[1].length <= level) { end = i; break; }
  }
  if (at < 0) throw new VaultError(`No heading "${heading}" in the note.`);
  let ins = end;
  while (ins > at + 1 && !lines[ins - 1].trim()) ins--;
  const cr = eol === "\r\n" ? "\r" : "";
  const added = add.split(eol).map((l) => l + cr);
  if (ins === lines.length) { // the section runs to the end of the file
    const head = lines.slice(0, ins).join("\n");
    return head + (head.endsWith("\n") || !head ? "" : eol) + add + eol;
  }
  lines.splice(ins, 0, ...added);
  return lines.join("\n");
}

export class Vault {
  constructor(root, { readOnly = false } = {}) {
    this.root = path.resolve(root);
    this.readOnly = readOnly;
    this.notes = new Map(); // path → note
    this.allPaths = new Set();
    this.unreadable = [];
    this.byName = new Map();
    this.cache = new Map(); // path → { mtimeMs, size, note }
  }

  /* ---------- reading the folder */

  /** Look at the folder again, including notebooks with no Markdown files. */
  async refresh() {
    const files = [];
    this.dirs = new Set();
    const walk = async (dir, rel) => {
      let ents;
      try { ents = await fs.readdir(dir, { withFileTypes: true }); }
      catch (e) { if (!rel) throw new VaultError(`Cannot read the vault folder ${this.root}: ${e.message}`); return; }
      for (const e of ents) {
        if (e.name.startsWith(".")) continue;
        const r = rel ? rel + "/" + e.name : e.name;
        if (e.isDirectory()) {
          if (r.toLowerCase() === "attachments") continue;
          this.dirs.add(r);
          await walk(path.join(dir, e.name), r);
        }
        else if (e.isFile()) files.push(r);
      }
    };
    await walk(this.root, "");
    this.allPaths = new Set(files);
    this.notes = new Map();
    this.unreadable = [];
    const cache = new Map();
    for (const p of files) {
      if (!isMd(p)) continue;
      try {
        const st = await fs.stat(this.abs(p));
        const c = this.cache.get(p);
        const note = c && c.mtimeMs === st.mtimeMs && c.size === st.size ? c.note : this.parseNote(p, strictUtf8.decode(await fs.readFile(this.abs(p))), st.mtimeMs);
        cache.set(p, { mtimeMs: st.mtimeMs, size: st.size, note });
        this.notes.set(p, note);
      } catch { this.unreadable.push(p); }
    }
    this.cache = cache;
    this.index();
    return this;
  }
  parseNote(p, diskText, mtime) {
    const raw = diskText.replace(/^\uFEFF/, "");
    const { fm: fmRaw, body } = splitNote(raw);
    let fm = {}, fmError = null;
    if (fmRaw) { try { fm = parseYaml(fmInner(fmRaw)); } catch (e) { fmError = String(e.message || e).split("\n")[0]; } }
    const created = Date.parse(fm.created ?? fm.date ?? "") || null;
    return { path: p, name: baseName(p), diskText, raw, body, fm, fmError, mtime, ctime: created || mtime, tags: noteTags(fm, body), links: noteLinks(body) };
  }
  index() {
    this.byName = indexPaths(this.notes.keys());
    this.descriptions = new Map();
    this.children = new Map();
    this.linksIn = new Map();
    const add = (dir, entry) => (this.children.get(dir) || this.children.set(dir, []).get(dir)).push(entry);
    for (const dir of this.dirs) add(dirName(dir), { path: dir, name: fileName(dir), kind: "notebook" });
    for (const p of this.allPaths) if (isIndexNote(p)) this.descriptions.set(dirName(p), p);
    for (const n of this.notes.values()) {
      if (!isIndexNote(n.path)) add(dirName(n.path), { path: n.path, name: n.name, kind: "note" });
      for (const lp of new Set(n.links)) { const r = this.resolve(lp, n.path); if (r && r !== n.path) (this.linksIn.get(r) || this.linksIn.set(r, new Set()).get(r)).add(n.path); }
    }
  }
  abs(rel) {
    const a = path.resolve(this.root, rel);
    const within = path.relative(this.root, a);
    if (within === ".." || within.startsWith(".." + path.sep) || path.isAbsolute(within)) throw new VaultError(`"${rel}" is outside the vault.`);
    return a;
  }
  /** The folder's name as it is in this vault (any letter case), else its usual name. */
  folder(name) {
    for (const dir of this.dirs) if (key(dir) === name) return dir;
    return name;
  }

  /* ---------- finding notes */

  /** Link resolution as in the app: an exact path, then by name (the same folder first, then the shortest path). */
  resolve(linkpath, source = "", notes = this.notes, names = this.byName) {
    if (!linkpath) return null;
    const lp = linkpath.trim().replace(/\\/g, "/");
    if (!lp) return null;
    const lower = key(lp);
    const withMd = isMd(lp) ? lower : lower + ".md";
    if (lp.startsWith("/")) {
      return [...notes.keys()].find((p) => key(p) === withMd.slice(1)) ?? null;
    }
    if (lp.includes("/")) {
      const rel = (dirName(source) ? key(dirName(source)) + "/" : "") + withMd;
      for (const p of notes.keys()) { const pl = key(p); if (pl === withMd || pl === rel) return p; }
    }
    const cands = names.get(key(baseName(withMd)));
    if (!cands?.length) return null;
    if (lp.includes("/")) { const hit = cands.find((p) => key(p).endsWith("/" + withMd)); if (hit) return hit; }
    if (cands.length === 1) return cands[0];
    return cands.find((p) => dirName(p) === dirName(source)) || [...cands].sort((a, b) => a.length - b.length)[0];
  }
  need(ref) {
    const exact = this.notes.get(ref.replace(/\\/g, "/").replace(/^\//, ""));
    if (exact) return exact;
    const lp = extractLinkpath(ref)?.replace(/\\/g, "/") ?? "";
    const name = key(lp.replace(/\.md$/i, ""));
    const paths = lp.includes("/") || isMd(lp)
      ? [...this.notes.keys()].filter((p) => key(p) === `${name.replace(/^\//, "")}.md`)
      : this.byName.get(name) ?? [];
    if (paths.length > 1) throw new VaultError(`Ambiguous note "${ref}". Use an exact path: ${paths.join("; ")}.`);
    if (paths.length) return this.notes.get(paths[0]);
    const words = norm(String(ref)).split(/\s+/).filter(Boolean);
    const near = [...this.notes.values()].filter((n) => words.some((w) => norm(n.name).includes(w))).slice(0, 5).map((n) => n.name);
    throw new VaultError(`No note named "${ref}".` + (near.length ? ` Similar names: ${near.join("; ")}.` : " Use search_notes to find it."));
  }
  notebook(ref) {
    const normalized = key(ref.trim().replace(/\\/g, "/").replace(/^\/|\/$/g, ""));
    const matches = [...this.dirs].filter((p) => key(p) === normalized);
    if (matches.length !== 1) throw new VaultError(`No unique notebook at "${ref}". Use its path from list_notes.`);
    return matches[0];
  }
  sortedChildren(dir, mode = "name") {
    const time = mode === "modified" ? "mtime" : mode === "created" ? "ctime" : null;
    const date = (entry) => this.notes.get(entry.kind === "notebook" ? this.descriptions.get(entry.path) : entry.path)?.[time] ?? 0;
    return [...(this.children.get(dir) ?? [])].sort((a, b) =>
      (time ? date(b) - date(a) : 0) || nameCollator.compare(a.name, b.name) || a.path.localeCompare(b.path));
  }
  summary(p) {
    const n = this.notes.get(p);
    const out = { name: n.name, path: p, kind: "note", notebook: dirName(p) || null };
    if (n.tags.length) out.tags = n.tags;
    out.modified = new Date(n.mtime).toISOString().slice(0, 16).replace("T", " ");
    return out;
  }

  /* ---------- reading */

  info() {
    const tags = new Map();
    for (const n of this.notes.values()) for (const t of n.tags) tags.set(t, (tags.get(t) || 0) + 1);
    return {
      vault: this.root, read_only: this.readOnly, today: formatMoment(new Date(), "YYYY-MM-DD dddd"), notes: this.notes.size,
      notebooks: this.dirs.size,
      top_level: this.sortedChildren("").slice(0, 100).map((entry) => entry.name),
      ...([...this.notes.values()].some((n) => key(n.path).startsWith("cards/") || "parents" in n.fm || "child_order" in n.fm)
        ? { legacy_layout_detected: true } : {}),
      tags: [...tags].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 100).map(([t, n]) => `${t} (${n})`),
      ...(this.unreadable.length ? { unreadable_files: this.unreadable } : {}),
    };
  }
  list({ notebook = null, depth = 1, sort = "name", limit = 200 } = {}) {
    const target = notebook ? this.notebook(notebook) : "";
    const out = [];
    let truncated = false;
    const walk = (dir, level) => {
      for (const entry of this.sortedChildren(dir, sort)) {
        if (out.length >= limit) { truncated = true; return; }
        const p = entry.path;
        const isNotebook = entry.kind === "notebook";
        const s = isNotebook
          ? { ...entry, notebook: dir || null, description_path: this.descriptions.get(p) ?? null }
          : this.summary(p);
        if (depth > 1) s.level = level;
        out.push(s);
        if (isNotebook && level < depth) walk(p, level + 1);
        if (truncated) return;
      }
    };
    walk(target, 1);
    return { notebook: target || null, count: out.length, ...(truncated ? { truncated: true } : {}), notes: out };
  }
  read(ref) {
    const n = this.need(ref);
    const meta = this.summary(n.path);
    if (n.fmError) meta.frontmatter_error = n.fmError;
    const back = [...(this.linksIn.get(n.path) ?? [])].sort(nameCollator.compare);
    if (back.length) meta.linked_from = back;
    const checklist = noteChecklist(n.raw);
    if (checklist.n) meta.checklist = { total: checklist.n, done: checklist.done };
    return { meta, text: n.raw };
  }
  search({ query, notebook = null, limit = 30 }) {
    const q = parseQuery(query);
    const scope = notebook ? `${this.notebook(notebook)}/` : null;
    const hits = [];
    for (const n of this.notes.values()) {
      if (scope && !n.path.startsWith(scope)) continue;
      const tags = n.tags.map((t) => norm(t.slice(1)));
      if (q.include.some((t) => !tags.includes(t)) || q.exclude.some((t) => tags.includes(t))) continue;
      const text = norm(n.name + "\n" + n.raw);
      if (!q.words.every((w) => text.includes(w))) continue;
      hits.push({ n, rank: q.words.length ? matchRank(q.words, n.name, headingsText(n.body)) : 1 });
    }
    hits.sort((a, b) => b.rank - a.rank || b.n.mtime - a.n.mtime);
    const found = hits.slice(0, limit).map(({ n }) => {
      const s = this.summary(n.path);
      const lines = n.body.split("\n");
      const i = q.words.length ? lines.findIndex((l) => q.words.some((w) => norm(l).includes(w))) : -1;
      const line = i >= 0 ? lines[i].trim() : plainText(n.body, 160);
      if (line) s.match = line.length > 240 ? line.slice(0, 240) + "…" : line;
      return s;
    });
    return { query, found: hits.length, ...(hits.length > limit ? { showing: limit } : {}), notes: found };
  }

  /* ---------- writing */

  canWrite() { if (this.readOnly) throw new VaultError("The server was started with --read-only: the vault cannot be changed."); }
  async checkDirectories(dir, { create = false } = {}) {
    if (!dir) return;
    await this.checkDirectories(dirName(dir));
    const stat = await fs.lstat(this.abs(dir)).catch((e) => { if (e.code !== "ENOENT") throw e; });
    if (!stat && create) {
      await fs.mkdir(this.abs(dir)).catch((e) => { if (e.code !== "EEXIST") throw e; });
      return this.checkDirectories(dir);
    }
    if (!stat?.isDirectory()) throw new VaultError(`"${dir}" is not a vault directory.`);
  }
  checkDestination(p, source) {
    const exists = [...this.allPaths, ...this.dirs].some((q) => q !== source && key(p) === key(q));
    if (exists) throw new VaultError(`A file or folder ${p} already exists.`);
  }
  async checkUnchanged(rel, before) {
    await this.checkDirectories(dirName(rel));
    let current;
    try {
      const file = this.abs(rel);
      if ((await fs.lstat(file)).isFile()) current = await fs.readFile(file);
    }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    if (!current?.equals(Buffer.from(before))) throw new VaultError(`${rel} changed on disk. Re-read the vault before retrying.`);
  }
  /** Publish complete text. A null snapshot means the destination must not exist. */
  async write(rel, before, text) {
    this.canWrite();
    await this.checkDirectories(dirName(rel));
    const dest = this.abs(rel);
    const temp = path.join(path.dirname(dest), `.supstack-mcp-${randomUUID()}.tmp`);
    const file = await fs.open(temp, "wx");
    try {
      try { await file.writeFile(text, "utf8"); }
      finally { await file.close(); }
      if (before === null) {
        // Publish without replacing a file created by the app or another server.
        await fs.link(temp, dest);
      } else {
        await this.checkUnchanged(rel, before);
        await fs.rename(temp, dest);
      }
      this.cache.delete(rel);
    } catch (e) {
      if (before === null && e.code === "EEXIST") throw new VaultError(`A file ${rel} already exists. Re-read the vault before retrying.`);
      throw e;
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
  async writeNote(n, raw) {
    const text = n.diskText.startsWith("\uFEFF") ? "\uFEFF" + raw : raw;
    await this.write(n.path, n.diskText, text);
  }
  title(title) {
    const clean = sanitizeTitle(title);
    if (!clean || clean.startsWith(".") || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean)) {
      throw new VaultError("Use a nonempty, visible title valid on the vault filesystem.");
    }
    return clean;
  }
  notePath(dir, file) {
    const p = join(dir, file);
    if (isIndexNote(p)) throw new VaultError(`${p} is reserved for a notebook description.`);
    return p;
  }
  notebookPath(parent, name) {
    const dir = join(parent, name);
    if (dir.toLowerCase() === "attachments" || /[. ]$/.test(dir)) throw new VaultError(`Invalid notebook path "${dir}".`);
    return dir;
  }
  async create({ title, body = "", notebook = null, tags = [] }) {
    this.canWrite();
    const clean = this.title(title);
    const dir = notebook === null ? "" : this.notebook(notebook);
    const p = this.notePath(dir, `${clean}.md`);
    this.checkDestination(p);
    const tg = [...new Set(tags.map(cleanTag).filter(Boolean))];
    const text = body.trim();
    await this.write(p, null, composeNote(tg.length ? { tags: tg } : {}, text ? `${text}\n` : ""));
    return { created: clean, path: p, notebook: dir || null };
  }
  async createNotebook({ title, parent = null, body = "" }) {
    this.canWrite();
    const name = this.title(title);
    const up = parent === null ? "" : this.notebook(parent);
    const dir = this.notebookPath(up, name);
    this.checkDestination(dir);
    await this.checkDirectories(up);
    try { await fs.mkdir(this.abs(dir)); }
    catch (e) {
      if (e.code === "EEXIST") throw new VaultError(`A file or folder ${dir} already exists.`);
      throw e;
    }
    const description = body.trim() ? `${dir}/index.md` : null;
    try { await this.write(description ?? `${dir}/.gitkeep`, null, description ? `${body.trim()}\n` : ""); }
    catch (e) {
      // Remove only a still-empty folder we just created.
      await fs.rmdir(this.abs(dir)).catch(() => {});
      throw e;
    }
    return { created: name, path: dir, description_path: description };
  }
  async keepEmpty(dir) {
    if (!dir) return;
    await this.checkDirectories(dir);
    const entries = await fs.readdir(this.abs(dir));
    if (entries.length === 0) {
      try { await fs.writeFile(this.abs(`${dir}/.gitkeep`), "", { flag: "wx" }); }
      catch (e) { if (e.code !== "EEXIST") throw e; }
    }
  }

  /** Change a note's text; its properties (frontmatter) stay as they are. */
  async edit({ note, body, append, heading, replace }) {
    this.canWrite();
    const n = this.need(note);
    const fmRaw = n.raw.slice(0, n.raw.length - n.body.length);
    let text = n.body;
    const did = [];
    if (body != null) { text = body; did.push("text replaced"); }
    for (const r of replace ?? []) {
      const count = text.split(r.old).length - 1;
      if (!r.old || !count) throw new VaultError(`The text to replace was not found in "${n.name}": ${JSON.stringify(r.old.slice(0, 120))}. Read the note and copy the text exactly.`);
      if (count > 1 && !r.all) throw new VaultError(`The text to replace occurs ${count} times in "${n.name}": give more of the surrounding text, or set all to true.`);
      text = text.split(r.old).join(r.new);
      did.push(count > 1 ? `${count} replacements` : "1 replacement");
    }
    if (append != null && append.trim()) { text = insertBlock(text, append, heading); did.push(heading ? `added under "${heading}"` : "appended"); }
    if (!did.length) throw new VaultError("Nothing to change: give body, append or replace.");
    if (fmRaw + text !== n.raw) await this.writeNote(n, fmRaw + text);
    return { note: n.name, path: n.path, changes: did };
  }

  async organize({ note, notebook, tags, add_tags, remove_tags }) {
    this.canWrite();
    const n = this.need(note);
    let to = n.path;
    if (notebook !== undefined) {
      if (isIndexNote(n.path)) throw new VaultError("Move its folder with organize_notebook.");
      to = this.notePath(notebook === null ? "" : this.notebook(notebook), fileName(n.path));
    }
    let raw = n.raw;
    if (tags || add_tags || remove_tags) {
      if (n.fmError) throw new VaultError(`The properties of "${n.name}" are not valid YAML (${n.fmError}); fix them first.`);
      const fm = structuredClone(n.fm);
      let list = tags ? [] : toStringList(fm.tags ?? fm.tag).flatMap((s) => s.split(/[,\s]+/)).map((s) => s.replace(/^#/, "")).filter(Boolean);
      for (const t of [...(tags ?? []), ...(add_tags ?? [])].map(cleanTag).filter(Boolean)) if (!list.some((x) => norm(x) === norm(t))) list.push(t);
      const drop = new Set((remove_tags ?? []).map((t) => norm(cleanTag(t))));
      list = list.filter((x) => !drop.has(norm(x)));
      delete fm.tag;
      if (list.length) fm.tags = list; else delete fm.tags;
      if (JSON.stringify(fm) !== JSON.stringify(n.fm)) raw = composeNote(fm, n.body);
    }
    const out = { note: n.name, path: to, changed: to !== n.path || raw !== n.raw, notebook: dirName(to) || null };
    if (to !== n.path) out.links_updated_in = await this.relocate(n.path, to, { note: n, raw });
    else if (raw !== n.raw) await this.writeNote(n, raw);
    const inBody = (remove_tags ?? []).map(cleanTag).filter((t) => [...n.body.matchAll(/(^|[\s,;])#([\p{L}\p{N}_/-]+)/gu)].some((m) => norm(m[2]) === norm(t)));
    if (inBody.length) out.note_text_still_has = inBody.map((t) => "#" + t);
    return out;
  }

  async organizeNotebook({ notebook, parent, title }) {
    this.canWrite();
    const from = this.notebook(notebook);
    const up = parent === undefined ? dirName(from) : parent === null ? "" : this.notebook(parent);
    if (up === from || up.startsWith(`${from}/`)) throw new VaultError("A notebook cannot move inside itself.");
    const to = this.notebookPath(up, title === undefined ? fileName(from) : this.title(title));
    const links = from === to ? [] : await this.relocate(from, to);
    return { notebook: from, path: to, changed: from !== to, links_updated_in: links };
  }

  /** Rename a note and update the links to it everywhere. */
  async rename({ note, title }) {
    this.canWrite();
    const n = this.need(note);
    if (isIndexNote(n.path)) throw new VaultError("Use convert_notebook_description to keep the folder, or organize_notebook to rename it.");
    const clean = this.title(title);
    if (clean === n.name) return { note: n.name, renamed: false };
    const to = this.notePath(dirName(n.path), `${clean}.md`);
    const links = await this.relocate(n.path, to, { note: n, raw: n.raw });
    return { renamed: n.name, to: clean, path: to, links_updated_in: links };
  }

  /** Turn a notebook description into a regular note in the same folder. */
  async convertNotebookDescription({ notebook, title }) {
    this.canWrite();
    const folder = this.notebook(notebook);
    const from = this.descriptions.get(folder);
    if (!from) throw new VaultError(`Notebook "${folder}" has no description.`);
    const note = this.need(from);
    const to = this.notePath(folder, `${this.title(title ?? fileName(folder))}.md`);
    const links = await this.relocate(from, to, { note, raw: note.raw });
    return { notebook: folder, from, path: to, links_updated_in: links };
  }

  /** Plan links using both layouts so duplicate titles continue to point at the same notes. */
  async relocate(from, to, file) {
    this.checkDestination(to, from);
    await this.checkDirectories(dirName(from));
    await this.checkDirectories(dirName(to));
    const moved = (p) => p === from || (!file && p.startsWith(`${from}/`));
    const destPath = (p) => moved(p) ? to + p.slice(from.length) : p;
    const finalNotes = new Map([...this.notes].map(([p, n]) => [destPath(p), n]));
    const names = indexPaths(finalNotes.keys());
    const rewrites = [];
    let own = file?.raw;
    for (const n of this.notes.values()) {
      const next = destPath(n.path);
      const text = n === file?.note ? own : n.raw;
      const raw = text.replace(/(!?\[\[)([^\]|#\n]+)([^\]\n]*\]\])/g, (match, start, link, end) => {
        const target = this.resolve(link, n.path);
        if (!target) return match;
        const newTarget = destPath(target);
        const byPath = /[/\\]/.test(link);
        if (!(byPath ? target !== newTarget : baseName(target) !== baseName(newTarget))
          && this.resolve(link, next, finalNotes, names) === newTarget) return match;
        const explicit = isMd(link.trim()) ? newTarget : newTarget.replace(/\.md$/i, "");
        const candidate = byPath ? (explicit.includes("/") ? explicit : `/${explicit}`) : baseName(newTarget);
        const nextLink = !link.trimStart().startsWith("/") && this.resolve(candidate, next, finalNotes, names) === newTarget
          ? candidate : `/${explicit}`;
        return start + nextLink + end;
      });
      if (n === file?.note) own = raw;
      else if (raw !== n.raw) rewrites.push([{ ...n, path: next }, n.path, raw]);
    }
    for (const [n, p] of rewrites) await this.checkUnchanged(p, n.diskText);
    const source = this.abs(from), dest = this.abs(to);
    const target = await fs.lstat(dest).catch((e) => { if (e.code !== "ENOENT") throw e; });
    if (file) await this.checkUnchanged(from, file.note.diskText);
    const original = await fs.lstat(source);
    const sameFile = key(from) === key(to) && target?.dev === original.dev && target.ino === original.ino;
    if (target && !sameFile) throw new VaultError(`A file or folder ${to} already exists.`);
    if (!file) {
      if (!original.isDirectory()) throw new VaultError(`"${from}" is not a vault directory.`);
      await fs.rename(source, dest);
    } else {
      const n = { ...file.note, path: to };
      if (sameFile) {
        await fs.rename(source, dest);
        if (own !== n.raw) await this.writeNote(n, own);
      } else {
        const text = n.diskText.startsWith("\uFEFF") ? "\uFEFF" + own : own;
        await this.write(to, null, text);
        await this.checkUnchanged(from, n.diskText);
        await fs.unlink(source);
      }
    }
    if (dirName(from) !== dirName(to)) await this.keepEmpty(dirName(from));
    for (const [n, , raw] of rewrites) await this.writeNote(n, raw);
    return rewrites.map(([n]) => n.path);
  }

  /** Delete a Markdown file, including a notebook description when explicitly selected. */
  async remove({ note }) {
    this.canWrite();
    const n = this.need(note);
    const file = fileName(n.path);
    let tp = ".trash/" + file, i = 1;
    await this.checkUnchanged(n.path, n.diskText);
    await this.checkDirectories(".trash", { create: true });
    const exists = async (p) => fs.lstat(this.abs(p)).then(() => true, (e) => { if (e.code === "ENOENT") return false; throw e; });
    while (await exists(tp)) tp = `.trash/${n.name} ${i++}.md`;
    await this.write(tp, null, n.diskText);
    await this.checkUnchanged(n.path, n.diskText);
    await fs.rm(this.abs(n.path));
    await this.keepEmpty(dirName(n.path));
    const back = [...(this.linksIn.get(n.path) ?? [])];
    return { deleted: n.name, copy: tp, ...(back.length ? { links_now_broken_in: back } : {}) };
  }

  /* ---------- daily notes */

  /** The daily note of a day, created empty (as the app does) when it is not there yet. */
  async daily(date, { create = true } = {}) {
    const day = parseDay(date || "today");
    if (!day) throw new VaultError(`Cannot read the date "${date}". Use YYYY-MM-DD, today, yesterday, tomorrow, fri or +3d.`);
    const p = `${this.folder(DAILY)}/${formatMoment(day, "YYYY-MM-DD")}.md`;
    const have = [...this.notes.keys()].find((x) => key(x) === key(p));
    if (have) return have;
    if (!create) return null;
    await this.checkDirectories(dirName(p), { create: true });
    await this.write(p, null, "");
    await this.refresh();
    return p;
  }
}
