import { icon } from './icons.js';
import {modelPicker} from './model-picker.js';
import {effortLabels, effortLevels} from './model-effort.js';
import { presets } from './model-presets.js';

const protocols = { openai: 'OpenAI Responses', compatible: 'Chat Completions', anthropic: 'Anthropic Messages' };
const routes = { openai: '/responses', compatible: '/chat/completions', anthropic: '/messages' };
const families = [...new Set(presets.map(entry => entry.category))];
const matches = (value, search) => value.toLowerCase().includes(search.trim().toLowerCase());

export function modelActions({ rpc, node, errorText, settings, update, selection, select, followingDefault, reportError }) {
  const dialog = document.querySelector('#settings-dialog');
  const heading = document.querySelector('#model-settings-title');
  const back = document.querySelector('#model-settings-back');
  const host = document.querySelector('#model-settings-content');
  let generation = 0;

  function action(label, onClick, className = 'subtle') {
    const button = node('button', className, label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }
  function errorLine() {
    const result = node('p', 'form-error model-feedback');
    result.setAttribute('role', 'status');
    return result;
  }
  function layout(title, returnTo) {
    generation++;
    heading.textContent = title;
    back.hidden = !returnTo;
    back.onclick = returnTo ?? null;
    host.replaceChildren();
    host.scrollTop = 0;
    return generation;
  }
  function searchBox(label, placeholder, filter) {
    const shell = node('div', 'model-search');
    shell.innerHTML = icon('search');
    const search = node('input');
    search.type = 'search';
    search.placeholder = placeholder;
    search.setAttribute('aria-label', label);
    search.addEventListener('input', () => filter(search.value));
    shell.append(search);
    return shell;
  }
  function mark(entry) {
    const badge = node('span', 'provider-mark', entry.mark ?? entry.name?.slice(0, 2));
    badge.setAttribute('aria-hidden', 'true');
    return badge;
  }
  function description(name, info) {
    const copy = node('span', 'provider-copy');
    copy.append(node('strong', '', name), node('small', '', info));
    return copy;
  }
  function selectField(label, values, value) {
    const wrapper = node('label', '', label);
    const input = node('select');
    input.setAttribute('aria-label', label);
    for (const [id, name] of values) {
      const option = node('option', '', name);
      option.value = id;
      input.append(option);
    }
    input.value = value;
    wrapper.append(input);
    return { wrapper, input };
  }
  function inputField(label, type, value, max, hint) {
    const wrapper = node('label', '', label);
    const input = node('input');
    input.type = type;
    input.value = value;
    input.maxLength = max;
    if (hint) input.placeholder = hint;
    wrapper.append(input);
    return { wrapper, input };
  }
  function open() {
    list();
    if (!dialog.open) dialog.showModal();
  }
  function list() {
    layout('模型设置');
    const { profiles, defaultSelection } = settings();
    const toolbar = node('div', 'model-toolbar');
    toolbar.append(node('h3', '', '已配置的供应商'), action('添加供应商', catalog, 'accent-button'));
    const rows = node('div', 'provider-list');
    host.append(toolbar, rows);
    if (!profiles.length) rows.append(node('p', 'empty-note', '添加供应商后即可选择模型。'));
    for (const profile of profiles) {
      const row = node('div', 'provider-row');
      const isDefault = defaultSelection?.profileId === profile.id;
      const info = node('div', 'provider-info');
      info.append(mark(profile), description(profile.name, protocols[profile.provider] + ' · ' + profile.baseUrl));
      if (isDefault) info.append(node('span', 'provider-status', '全局默认'));
      const footer = node('div', 'provider-options');
      const model = selectField('模型', profile.models.map(id => [id, id]), isDefault ? defaultSelection.model : profile.model);
      const status = errorLine();
      const use = action('设为全局默认', async () => {
        use.disabled = true;
        try {
          update(await rpc('models/default', { profileId: profile.id, model: model.input.value }));
          if (dialog.open && row.isConnected) list();
        } catch (error) { status.textContent = errorText(error); }
        finally { use.disabled = false; }
      });
      footer.append(model.wrapper, use, action('编辑', () => editor(profile, list)));
      row.append(info, footer, status);
      rows.append(row);
    }
  }

  function catalog() {
    layout('添加供应商', list);
    let category = '全部';
    let query = '';
    const sidebar = node('nav', 'provider-categories');
    sidebar.setAttribute('aria-label', '供应商分类');
    const matchesHost = node('div', 'provider-matches');
    function render() {
      const results = presets.filter(entry => matches([entry.name, entry.baseUrl, entry.keywords].join(' '), query));
      for (const button of sidebar.children) {
        const name = button.dataset.category;
        button.querySelector('small').textContent = name === '全部' ? results.length : results.filter(entry => entry.category === name).length;
        button.setAttribute('aria-pressed', String(name === category));
      }
      matchesHost.replaceChildren();
      if (category === '全部' || category === '自定义') {
        const grid = node('div', 'provider-grid');
        const custom = action('', () => editor({}, catalog), 'provider-card');
        const glyph = node('span', 'provider-mark custom-mark');
        glyph.innerHTML = icon('settings');
        custom.append(glyph, description('自定义配置', '手动输入请求地址和 API Key'));
        grid.append(custom);
        matchesHost.append(grid);
      }
      for (const family of families) {
        if (category !== '全部' && category !== family) continue;
        const group = results.filter(entry => entry.category === family);
        if (!group.length) continue;
        const grid = node('div', 'provider-grid');
        for (const entry of group) {
          const card = action('', () => editor(entry, catalog), 'provider-card');
          card.append(mark(entry), description(entry.name, new URL(entry.baseUrl).host));
          grid.append(card);
        }
        matchesHost.append(node('h3', 'provider-family', family), grid);
      }
      if (!results.some(entry => category === '全部' || entry.category === category) && category !== '自定义') {
        matchesHost.append(node('p', 'empty-note', '没有匹配的供应商'));
      }
      matchesHost.scrollTop = 0;
    }
    for (const name of ['全部', ...families, '自定义']) {
      const button = action(name, () => { category = name; render(); }, 'category-button');
      button.dataset.category = name;
      button.append(node('small'));
      sidebar.append(button);
    }
    const search = searchBox('搜索供应商', '搜索名称或网址，例如 Kimi、智谱、OpenRouter', value => { query = value; render(); });
    const body = node('div', 'provider-library');
    body.append(sidebar, matchesHost);
    host.append(search, body);
    render();
    search.querySelector('input').focus();
  }

  function editor(profile, returnTo, onSaved = list) {
    const screen = layout(profile.id ? '编辑供应商' : '配置供应商', returnTo);
    const form = node('form', 'provider-form');
    const name = inputField('供应商名称', 'text', profile.name ?? '', 100, '例如我的 OpenAI 接口');
    name.input.required = true;
    const protocol = selectField('接口协议', Object.entries(protocols), profile.provider ?? 'compatible');
    const auth = selectField('认证方式', [['auto', '按协议自动选择'], ['bearer', 'Bearer Token'], ['none', '无认证']], profile.auth ?? 'auto');
    const address = inputField('API 地址', 'url', profile.baseUrl ?? '', 2_000, 'https://example.com/v1');
    address.input.required = true;
    const key = inputField('API Key', 'password', '', 4_000, '输入 API Key');
    key.input.autocomplete = 'off';
    const clearWrap = node('label', 'model-check');
    const clear = node('input');
    clear.type = 'checkbox';
    clearWrap.append(clear, document.createTextNode('移除已保存的 API Key'));
    const endpoint = node('small', 'endpoint-preview');
    const keyNote = node('small', 'endpoint-preview');
    const modelLabel = node('label', '', '模型列表');
    const modelIds = node('textarea');
    modelIds.rows = 4;
    modelIds.placeholder = '每行一个模型 ID，或从接口获取';
    modelIds.setAttribute('spellcheck', 'false');
    modelIds.value = (profile.models ?? []).map(id => Object.hasOwn(profile.contextWindows || {}, id) ? id + ' | ' + profile.contextWindows[id] : id).join('\n');
    modelLabel.append(modelIds, node('small', 'endpoint-preview', '优先采用官方模型规格。自定义模型可填写备用窗口，例如 my-model | 128000。'));
    const defaultModel = selectField('此供应商的默认模型', [], '');
    const effort = selectField('推理强度', [['', '由供应商决定'], ...Object.entries(effortLabels)], profile.effort ?? '');
    const modelLine = node('div', 'provider-fields');
    modelLine.append(defaultModel.wrapper, effort.wrapper);
    const setDefault = node('input');
    setDefault.type = 'checkbox';
    const defaultWrap = node('label', 'model-check');
    defaultWrap.append(setDefault, document.createTextNode('同时设为全局默认'));
    const fields = node('div', 'provider-fields');
    fields.append(protocol.wrapper, auth.wrapper);
    const keyField = node('div', 'provider-key');
    keyField.append(key.wrapper, clearWrap, keyNote);
    const feedback = errorLine();
    const discovered = node('div', 'discovered-models');
    discovered.hidden = true;
    const controls = node('div', 'provider-options');
    const footer = node('div', 'dialog-actions');
    const modelRows = () => modelIds.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
      const match = /^(.*?)\s+\|\s*(.*)$/.exec(line);
      return match ? [match[1].trim(), Number(match[2])] : [line];
    });
    const parseModels = () => [...new Set(modelRows().map(([id]) => id))];
    function updateModels(preferred = defaultModel.input.value) {
      const ids = parseModels();
      defaultModel.input.replaceChildren(...ids.map(id => {
        const option = node('option', '', id);
        option.value = id;
        return option;
      }));
      defaultModel.input.value = ids.includes(preferred) ? preferred : (ids[0] ?? '');
      defaultModel.input.disabled = !ids.length;
    }
    function updateConnection() {
      const value = address.input.value.trim().replace(/\/+$/, '');
      const route = routes[protocol.input.value];
      endpoint.textContent = value ? '请求地址 ' + value + (value.endsWith(route) ? '' : route) : '可填写 API 基础地址或完整请求地址';
      const levels = effortLevels(protocol.input.value,defaultModel.input.value);
      effort.wrapper.hidden = !levels.length;
      for (const option of effort.input.options) option.disabled = !!option.value && !levels.includes(option.value);
      if (effort.input.selectedOptions[0]?.disabled) effort.input.value = '';
      const noAuth = auth.input.value === 'none';
      key.input.disabled = noAuth;
      const matching = value === profile.baseUrl && protocol.input.value === profile.provider && auth.input.value === profile.auth;
      key.input.placeholder = matching && profile.hasKey ? '已配置，留空保留' : '输入 API Key';
      keyNote.textContent = !matching && profile.hasKey && !noAuth ? '接口地址、协议或认证方式已更改，请填写该接口的 API Key。' : '';
      clearWrap.hidden = noAuth || !profile.hasKey || !matching;
      if (clearWrap.hidden) clear.checked = false;
    }
    function payload() {
      return { id: profile.id, name: name.input.value, provider: protocol.input.value, auth: auth.input.value,
        baseUrl: address.input.value, key: key.input.disabled ? '' : key.input.value, clearKey: clear.checked,
        models: parseModels(), contextWindows: Object.fromEntries(modelRows().filter(row => row.length === 2)), model: defaultModel.input.value || undefined, effort: effort.input.value, makeDefault: setDefault.checked };
    }
    const save = node('button', 'accent-button', '保存供应商');
    save.type = 'submit';
    const active = () => dialog.open && generation === screen;
    let saving = false;
    const fetching = action('获取模型', () => probe(true));
    const testing = action('测试连接', () => probe(false));
    function setBusy(busy) {
      saving = busy;
      for (const control of [testing, fetching, save, remove].filter(Boolean)) control.disabled = busy;
    }
    async function probe(discover) {
      if (saving || !address.input.reportValidity()) return;
      const input = payload();
      feedback.textContent = discover ? '正在获取模型…' : '正在测试模型…';
      feedback.classList.remove('form-error');
      setBusy(true);
      try {
        const result = await rpc(discover ? 'models/discover' : 'models/test', input);
        if (!active()) return;
        if (discover && (input.baseUrl !== address.input.value || input.provider !== protocol.input.value || input.auth !== auth.input.value)) {
          feedback.textContent = '接口配置已改变，请重新获取模型。';
          return;
        }
        if (discover) {
          renderDiscovered(result);
          feedback.textContent = result.length ? '获取到 ' + result.length + ' 个模型' : '接口返回了空模型列表';
        } else {
          feedback.textContent = '连接成功，模型已返回回复。';
        }
      } catch (error) {
        if (!active()) return;
        feedback.classList.add('form-error');
        feedback.textContent = errorText(error);
      } finally { setBusy(false); }
    }
    function renderDiscovered(ids) {
      discovered.replaceChildren();
      discovered.hidden = !ids.length;
      const results = node('div', 'discovered-list');
      function filter(query) {
        const found = ids.filter(id => matches(id, query));
        results.replaceChildren(...found.slice(0, 60).map(id => action(id, () => {
          const current = parseModels();
          if (!current.includes(id)) modelIds.value = [modelIds.value.trim(), id].filter(Boolean).join('\n');
          updateModels();
        }, 'model-discovered-option')));
        if (found.length > 60) results.append(node('small', 'empty-note', '显示前 60 项，可搜索其余模型'));
        if (!found.length) results.append(node('small', 'empty-note', '没有匹配的模型'));
      }
      discovered.append(searchBox('搜索已获取的模型', '搜索并点击添加模型', filter), results);
      filter('');
    }
    const remove = profile.id ? action('移除供应商', () => confirmRemoval(profile, () => editor(profile, returnTo)), 'subtle remove-provider') : null;
    controls.append(fetching, testing);
    if (remove) footer.append(remove);
    footer.append(action('取消', returnTo), save);
    form.append(name.wrapper, fields, address.wrapper, endpoint, keyField, modelLabel, modelLine, controls, discovered, defaultWrap, feedback, footer);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (saving) return;
      setBusy(true);
      feedback.classList.add('form-error');
      feedback.textContent = '';
      try {
        update(await rpc('models/save', payload()));
        key.input.value = '';
        if (active()) onSaved();
      } catch (error) { if (active()) feedback.textContent = errorText(error); }
      finally { setBusy(false); }
    });
    for (const field of [address.input, protocol.input, auth.input]) {
      field.addEventListener('input', () => { updateConnection(); discovered.hidden = true; });
    }
    defaultModel.input.addEventListener('change',updateConnection);
    modelIds.addEventListener('input', () => { updateModels(); updateConnection(); });
    host.append(form);
    updateModels(profile.model);
    updateConnection();
  }

  function confirmRemoval(profile, cancel) {
    layout('移除供应商', cancel);
    const status = errorLine();
    const confirm = action('确认移除', async () => {
      confirm.disabled = true;
      try {
        update(await rpc('models/remove', { id: profile.id }));
        if (dialog.open && confirm.isConnected) list();
      } catch (error) { status.textContent = errorText(error); }
      finally { confirm.disabled = false; }
    }, 'accent-button');
    const buttons = node('div', 'dialog-actions');
    buttons.append(action('取消', cancel), confirm);
    host.append(node('p', '', '移除「' + profile.name + '」及其 API Key。使用此供应商的会话需要重新选择模型。'), status, buttons);
  }

  const pick = modelPicker({node, action, settings, selection, select, followingDefault, manage:open, errorText, reportError});
  function editCredentials(profile) {
    const close = () => dialog.close();
    editor(profile, close, close);
    dialog.showModal();
    host.querySelector('input[type=password]').focus();
  }
  return { open, pick, editCredentials };
}
