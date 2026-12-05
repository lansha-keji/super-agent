import { icon } from './icons.js';

function webAddress(value) {
  const address = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(value) ? 'http://' + value : value;
  try {
    const url = new URL(address);
    if (['http:', 'https:'].includes(url.protocol)) return url.href;
  } catch {}
}

export function launcher({ $, node, button, dock, rpc, project, openFile, openFolder, showChanges, openWeb, sites, sideHistory, openSide, esc }) {
  const query = $('#launch-query'), results = $('#launch-results');
  let timer, revision = 0;
  const active = (version, id) => version === revision && !$('#home-panel').hidden && project()?.id === id;
  const openEntry = entry => entry.directory ? openFolder(entry.path) : openFile(entry.path);

  async function search(submit = false) {
    clearTimeout(timer);
    const version = ++revision, id = project()?.id, value = query.value.trim();
    results.replaceChildren();
    results.hidden = !value;
    $('#launch-sections').hidden = !!value;
    if (!value) return;
    const url = webAddress(value);
    const entries = url || !id ? [] : await rpc('file/search', { id, query: value });
    if (!active(version, id)) return;
    const options = url ? [[url, 'globe', () => openWeb(url)]] :
      entries.map(entry => [entry.path, entry.directory ? 'folder' : 'edit', () => openEntry(entry)]);
    if (submit && options.length) return options[0][2]();
    for (const [label, symbol, open] of options) {
      const row = button(label, open, 'folder-entry');
      row.insertAdjacentHTML('afterbegin', icon(symbol));
      results.append(row);
    }
    if (!options.length) results.append(node('p', 'empty-note', '没有匹配的文件'));
  }
  query.addEventListener('input', () => {
    revision++;
    clearTimeout(timer);
    timer = setTimeout(esc(search), 110);
  });
  $('#launch-search').addEventListener('submit', e => { e.preventDefault(); void esc(() => search(true))(); });
  return () => dock.open('home', 'new', '新标签页', async () => {
    query.value = '';
    await search();
    query.focus();
    const version = revision, id = project()?.id;
    const recent = $('#launch-history');
    const links = [
      ...sideHistory().map(thread => [thread.title, 'chat', () => openSide(thread.id)]),
      ...sites(id).map(url => [url, 'globe', () => openWeb(url)]),
    ];
    recent.hidden = !links.length;
    recent.replaceChildren();
    if (links.length) recent.append(node('div', 'launch-heading', '此对话的侧聊与网站'));
    for (const [label, symbol, action] of links) {
      const row = button(label, action, 'folder-entry');
      row.insertAdjacentHTML('afterbegin', icon(symbol));
      recent.append(row);
    }
    const recommended = $('#launch-recommended'), cards = $('#launch-cards');
    recommended.hidden = true;
    cards.replaceChildren();
    $('#launch-changes').replaceChildren();
    void showChanges($('#launch-changes'),id);
    if (!id) return;
    const entries = await rpc('folder/list', { id, path: '.' });
    if (!active(version, id)) return;
    const pages = entries.filter(entry => !entry.directory && /\.html?$/i.test(entry.name))
      .sort((a, b) => Number(/^index\.html?$/i.test(b.name)) - Number(/^index\.html?$/i.test(a.name)));
    for (const entry of pages.slice(0, 3)) {
      const card = button('', () => openFile(entry.path), 'launch-card');
      const thumb = node('span', 'launch-thumb');
      thumb.innerHTML = icon('globe');
      card.append(thumb, node('span', '', entry.name), node('small', '', '网站'));
      cards.append(card);
    }
    recommended.hidden = !pages.length;
  });
}
