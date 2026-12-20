// Marks the searched words, with the same Hebrew rules as ask: one-letter prefixes
// attach to the word, and מע"מ is the same word as מע״מ.
const EDGE = '[\\p{L}\\p{M}\\p{N}_]';

export function matcher(query, alternatives = []) {
  const marked = query.replace(/(?<=[א-ת])"(?=[א-ת])/g, '״');
  const words = [...alternatives];
  if (!/(?:^|[\s(])(?:-|NOT\s*)\(/i.test(marked)) {
    let negate = false;
    for (const [token] of marked.matchAll(/-?(?:[a-zA-Z_]\w*:)?(?:"(?:\\.|[^"\\])*"|[^\s()"]+)/g)) {
      if (token === 'NOT') { negate = true; continue; }
      if (!negate && !/^(?:-[^-]|[a-zA-Z_]\w*:|AND$|OR$|NEAR$|EXCL$|ADJ$)/.test(token)) {
        const word = token.replace(/^"|"$|^\*+|\*+$/g, '').trim();
        if (word) words.push(word);
      }
      negate = false;
    }
  }
  const bodies = words.map((word) => {
    const body = word
      .replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
      .replace(/(?<=\p{L})["״](?=\p{L})/gu, '["״]')
      .replace(/\s+/g, '\\s+');
    const prefix = /^[א-ת]/.test(word) ? '[ובהלמשכ]{0,3}' : '';
    return `(?<!${EDGE})${prefix}${body}(?!${EDGE})`;
  });
  return bodies.length ? new RegExp(bodies.join('|'), 'giu') : null;
}

export function contains(regex, text) {
  if (!regex) return false;
  regex.lastIndex = 0;
  return regex.test(text);
}

export function highlight(root, regex) {
  if (!regex) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    if (!walker.currentNode.parentElement?.closest('mark')) nodes.push(walker.currentNode);
  }
  for (const node of nodes) {
    const text = node.data;
    const out = document.createDocumentFragment();
    let end = 0;
    for (const m of text.matchAll(regex)) {
      if (!m[0]) continue;
      const mark = document.createElement('mark');
      mark.textContent = m[0];
      out.append(text.slice(end, m.index), mark);
      end = m.index + m[0].length;
    }
    if (end) {
      out.append(text.slice(end));
      node.replaceWith(out);
    }
  }
}
