import { icon, contextRing } from './icons.js';

export function slashMenu({ input, menu, commands, changed, onError }) {
  let levels = [], visible = [], index = 0, generation = 0;
  function close() {
    generation++;
    levels = [];
    visible = [];
    menu.hidden = true;
    input.removeAttribute('aria-activedescendant');
  }
  function highlight(next, scroll) {
    index = next;
    for (const [i, row] of Array.from(menu.children).entries()) row.setAttribute('aria-selected', String(i === next));
    const row = menu.children[next];
    if (!row) return;
    input.setAttribute('aria-activedescendant', row.id);
    if (scroll) row.scrollIntoView({ block: 'nearest' });
  }
  function paint(rows, selected = 0) {
    visible = rows;
    menu.replaceChildren();
    rows.forEach((entry, i) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.tabIndex = -1;
      row.id = 'slash-option-' + i;
      row.setAttribute('role', 'option');
      if (entry.disabled) row.setAttribute('aria-disabled', 'true');
      row.innerHTML = entry.icon === 'compact' ? contextRing(entry.percent) : icon(entry.icon);
      for (const [tag, value] of [['span', entry.label], ['small', entry.hint]]) {
        const text = document.createElement(tag);
        text.textContent = value || '';
        row.append(text);
      }
      row.title = [entry.label, entry.hint].filter(Boolean).join(' · ');
      if (entry.children) row.insertAdjacentHTML('beforeend', icon('chevron-right'));
      row.onpointermove = () => highlight(i, false);
      row.onclick = () => { highlight(i, false); void choose(); };
      menu.append(row);
    });
    menu.hidden = false;
    highlight(selected, true);
  }
  function back() {
    const parent = levels.pop();
    if (parent) paint(parent.rows, parent.index);
    else close();
  }
  async function choose() {
    const selected = visible[index];
    if (!selected || selected.disabled) return;
    if (selected.back) return back();
    const version = ++generation;
    try {
      if (selected.children) {
        const children = await selected.children();
        if (version !== generation) return;
        levels.push({ rows: visible, index });
        paint([{ label: selected.label, icon: 'chevron-left', hint: '返回', back: true }, ...children], children.length ? 1 : 0);
      } else {
        close();
        input.value = '';
        changed();
        await selected.run();
      }
    } catch (error) { onError(error); }
  }
  function sync() {
    close();
    if (!/^\/[^/\s]*$/u.test(input.value) || input.disabled) return;
    const query = input.value.slice(1).toLowerCase();
    const rows = commands().filter(entry => !query || [entry.label, entry.alias].some(word => word?.toLowerCase().includes(query)));
    if (rows.length) paint(rows);
  }
  input.addEventListener('input', e => { if (!e.isComposing) sync(); });
  input.addEventListener('compositionstart', close);
  input.addEventListener('compositionend', sync);
  input.addEventListener('blur', close);
  menu.addEventListener('mousedown', e => e.preventDefault());
  input.form.querySelector('[type=submit]').addEventListener('mousedown', e => { if (!menu.hidden) e.preventDefault(); });
  return {
    close,
    refresh() {
      if (menu.hidden || levels.length) return;
      const next = commands();
      for (const [i, old] of visible.entries()) {
        const entry = next.find(candidate => candidate.alias === old.alias);
        if (!entry) continue;
        const row = menu.children[i];
        if (entry.disabled !== old.disabled) row.setAttribute('aria-disabled', String(Boolean(entry.disabled)));
        if (entry.hint !== old.hint) {
          row.querySelector('small').textContent = entry.hint;
          row.title = entry.label + ' · ' + entry.hint;
        }
        if (entry.percent !== old.percent) row.firstElementChild.outerHTML = contextRing(entry.percent);
        visible[i] = entry;
      }
    },
    submit() { if (menu.hidden) return false; void choose(); return true; },
    key(e) {
      if (menu.hidden || e.isComposing || e.keyCode === 229 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        highlight((index + visible.length + (e.key === 'ArrowDown' ? 1 : -1)) % visible.length, true);
      } else if (e.key === 'Enter' || (e.key === 'ArrowRight' && visible[index]?.children)) void choose();
      else if (e.key === 'Escape' || (e.key === 'ArrowLeft' && levels.length)) back();
      else return false;
      e.preventDefault();
      return true;
    },
  };
}
