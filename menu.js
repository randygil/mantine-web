// Finds the question a program is asking on screen, to answer it with buttons.

const POINTER = /^(\s*)[❯›](\s+|$)/;
const NUMBERED = /^\s*(?:[❯›]\s+)?(\d+)\.\s+(.*)$/;
const RULE = /^[\s─━╌┄═]*$/;
// Without the line that explains the keys it is not a question: Claude also
// draws the pointer next to the messages and to the box where one writes them.
const HINT = /\b(enter|esc|tab) to (?!interrupt)\w/i;

const indent = (t) => t.length - t.trimStart().length;
const clean = (t) => t.replace(/\s*\((esc|shift\+tab)\)\s*$/i, '').trim();

/**
 * `lines` are those on screen, `{ text, color }`, from top to bottom; `color`
 * is the one of its first letter. Returns `{ options, current }` or null. Each
 * option has `label`, `detail` and, if it can be chosen by it, `number`.
 */
export function findMenu(lines) {
  lines = lines.map((l) => ({ ...l, text: l.text.replace(/^(\s*)[│┃]/, '$1 ').replace(/[│┃]\s*$/, '').trimEnd() }));
  // The last pointer is the live one; those above are from past messages.
  const at = lines.findLastIndex((l) => POINTER.test(l.text));
  if (at < 0) return null;
  const column = POINTER.exec(lines[at].text)[0].length;
  const hint = lines.findLastIndex((l) => HINT.test(l.text));
  if (hint <= at || column === lines[at].text.length) return null;
  return numbered(lines, at, hint) ?? plain(lines, at, hint, column);
}

function numbered(lines, at, hint) {
  const own = NUMBERED.exec(lines[at].text);
  if (!own) return null;
  let first = at;
  for (let i = at - 1, n = own[1] - 1; i >= 0 && n > 0; i--) {
    if (+NUMBERED.exec(lines[i].text)?.[1] === n) [first, n] = [i, n - 1];
  }
  const options = [];
  let current = 0;
  let open = null;
  for (let i = first; i < hint; i++) {
    const { text, color } = lines[i];
    const m = NUMBERED.exec(text);
    if (m && (!options.length || +m[1] === options.at(-1).number + 1)) {
      if (i === at) current = options.length;
      options.push({ number: +m[1], label: m[2], detail: '' });
      open = { color: lines[i].color, column: text.indexOf(`${m[1]}.`) };
    } else if (RULE.test(text)) open = null;
    else if (open) {
      // The rest of a long label keeps its color; a description does not.
      const o = options.at(-1);
      const same = !o.detail && color === open.color;
      if (same) o.label += ` ${text.trim()}`;
      else o.detail += `${o.detail && ' '}${text.trim()}`;
    }
  }
  for (const o of options) o.label = clean(o.label);
  return options.length > 1 ? { options, current } : null;
}

function plain(lines, at, hint, column) {
  const fits = (i) => i >= 0 && i < hint && lines[i].text && indent(lines[i].text) === column;
  let first = at;
  let last = at;
  while (fits(first - 1)) first--;
  while (fits(last + 1)) last++;
  // The explanation comes right after the options.
  if (lines.slice(last + 1, hint).some((l) => l.text)) return null;
  const options = lines.slice(first, last + 1).map((l) => ({ label: clean(l.text.replace(POINTER, '')), detail: '' }));
  // A long list is easier to walk with the arrows.
  return options.length > 1 && options.length <= 8 ? { options, current: at - first } : null;
}
