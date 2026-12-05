export function editList({ edits, oldString, newString }) {
  if (edits !== undefined) {
    if (Array.isArray(edits) && edits.length && oldString === undefined && newString === undefined) return edits;
    throw new TypeError('provide a non-empty edits array (do not mix with oldString/newString)');
  }
  if (typeof oldString === 'string' && oldString && typeof newString === 'string') return [{ oldString, newString }];
  throw new TypeError('edits must be a non-empty array of { oldString, newString }');
}

export function applyEdits(original, edits) {
  const matches = edits.map((edit, index) => {
    let { oldString, newString } = edit ?? {};
    if (typeof oldString !== 'string' || !oldString || typeof newString !== 'string') {
      throw new TypeError(`edits[${index}] requires non-empty oldString and string newString`);
    }
    let start = original.indexOf(oldString);
    if (start < 0 && oldString.includes('\n') && !oldString.includes('\r')) {
      oldString = oldString.replaceAll('\n', '\r\n');
      newString = newString.replace(/\r?\n/g, '\r\n');
      start = original.indexOf(oldString);
    }
    if (start < 0) throw new Error(`WORKSPACE_EDIT_NOT_FOUND: edits[${index}].oldString does not occur in this version. Copy it exactly from workspace_read (indentation, tabs, punctuation).`);
    let count = 1;
    for (let pos = start; (pos = original.indexOf(oldString, pos + 1)) >= 0;) count++;
    if (count > 1) throw new Error(`WORKSPACE_EDIT_AMBIGUOUS: edits[${index}].oldString occurs ${count} times; add surrounding lines so it is unique.`);
    return { index, start, end: start + oldString.length, newString };
  }).sort((a, b) => a.start - b.start);

  const parts = [];
  let cursor = 0;
  for (const { index, start, end, newString } of matches) {
    if (start < cursor) throw new Error(`WORKSPACE_EDIT_OVERLAP: edits[${index}] overlaps another edit; merge them into one.`);
    parts.push(original.slice(cursor, start), newString);
    cursor = end;
  }
  return parts.join('') + original.slice(cursor);
}
