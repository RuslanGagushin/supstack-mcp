/* Checklist counts as in Supstack's web/src/js/core/checklist.js. */
const BOX_ITEM_RE = /^([ \t]*)([-*+]|\d+[.)])[ \t]+\[([ xX])\](?:[ \t]+|$)(.*)$/;

/** Count open and ticked boxes outside frontmatter and fenced code blocks. */
export function noteChecklist(raw) {
  const lines = raw.split("\n");
  let i = 0, n = 0, done = 0, inCode = false;
  if (/^---\s*$/.test(lines[0])) {
    for (i = 1; i < lines.length; i++) {
      if (/^(---|\.\.\.)\s*$/.test(lines[i])) { i++; break; }
    }
  }
  for (; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (/^\s*(```|~~~)/.test(line)) { inCode = !inCode; continue; }
    if (inCode) continue;
    const match = BOX_ITEM_RE.exec(line);
    if (!match) continue;
    n++;
    if (match[3] !== " ") done++;
  }
  return { n, done };
}
