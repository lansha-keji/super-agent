import {effortLabels, effortLevels, effectiveEffort, resolveModel} from '../public/model-effort.js';
import { randomUUID } from 'node:crypto';
import { sample, fetchModels, modelRoute } from './providers.js';
import { defaults } from './store.js';

const protocols = { openai: 'OpenAI Responses', anthropic: 'Anthropic Messages', compatible: 'Chat Completions' };
const efforts = ['', ...Object.keys(effortLabels)];
const localHosts = ['localhost', '127.0.0.1', '[::1]'];
const envNames = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', compatible: 'SUPER_AGENT_API_KEY' };

function setting(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value.trim())) throw new Error(label + '格式无效');
  return value.trim();
}

function connection({ provider, baseUrl, auth = 'auto' }) {
  if (!Object.hasOwn(protocols, provider)) throw new Error('请选择接口协议');
  if (!['auto', 'bearer', 'none'].includes(auth)) throw new Error('认证方式无效');
  let url;
  try { url = new URL(setting(baseUrl, 'API 地址', 2_000)); }
  catch { throw new Error('API 地址无效'); }
  const local = localHosts.includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) {
    throw new Error('请填写 HTTPS 地址或本机 HTTP 地址');
  }
  const address = url.href.replace(/\/+$/, '');
  if (Object.keys(protocols).some(other => other !== provider && address.endsWith(modelRoute(other)))) {
    throw new Error('API 地址与所选协议不匹配');
  }
  return { provider, baseUrl: address, auth };
}

export class ModelSettings {
  constructor(store, { readSecret, writeSecret, hasSecret, notify }) {
    Object.assign(this, { store, readSecret, writeSecret, hasSecret, notify });
    if (store.state.modelSettings) return;
    const previous = store.state.settings ?? defaults;
    const id = 'legacy-' + previous.provider;
    const profile = {
      id, name: { openai: 'OpenAI', anthropic: 'Anthropic', compatible: '兼容接口' }[previous.provider],
      ...previous, models: [previous.model], auth: 'auto', secretId: previous.provider, envName: envNames[previous.provider],
    };
    store.state.modelSettings = { profiles: [profile], defaultSelection: { profileId: id, model: previous.model } };
    delete store.state.settings;
  }

  get data() { return this.store.state.modelSettings; }

  profile(id) {
    const profile = this.data.profiles.find(entry => entry.id === id);
    if (!profile) throw new Error('请选择一个已配置的供应商');
    return profile;
  }

  overview() {
    return {
      defaultSelection: this.data.defaultSelection,
      profiles: this.data.profiles.map(({ secretId, envName, ...profile }) => {
        const hasSavedKey = Boolean(secretId && this.hasSecret(secretId));
        return { ...profile, hasSavedKey, hasKey: hasSavedKey || Boolean(envName && process.env[envName]) };
      }),
    };
  }

  selection(selection) {
    const model = selection?.model;
    const profile = this.profile(selection?.profileId);
    if (!profile.models.includes(model)) throw new Error('请选择该供应商下的有效模型');
    const effort = selection.effort;
    if (effort !== undefined && effort !== '' && !effortLevels(profile.provider, model).includes(effort)) throw new Error('当前模型不支持该思考强度');
    return { profileId: profile.id, model, ...(effort !== undefined && {effort}) };
  }

  threadSelection(input) {
    if (input.profileId || input.model) return this.selection(input);
    if (!input.effort) throw new Error('请选择模型或思考强度');
    this.selection(resolveModel(input, this.data.defaultSelection));
    return {effort:input.effort};
  }

  config(selection = this.data.defaultSelection) {
    if (!selection) throw new Error('请先在模型设置中添加供应商');
    const resolved = resolveModel(selection, this.data.defaultSelection);
    const selected = this.selection({profileId:resolved?.profileId, model:resolved?.model});
    const profile = this.profile(selected.profileId);
    const { id, provider, baseUrl, auth, contextWindows, secretId, envName } = profile;
    const effort = effectiveEffort(profile, resolved);
    const key = auth === 'none' ? '' : (secretId && this.readSecret(secretId)) || (envName && process.env[envName]) || '';
    return { profileId: id, provider, baseUrl, auth, effort, model: selected.model, contextWindow: Object.hasOwn(contextWindows || {}, selected.model) ? contextWindows[selected.model] : undefined, key };
  }

  credentials(input, current, config) {
    const key = input.key ?? '';
    if (typeof key !== 'string' || key.length > 4_000 || /[\u0000-\u001f\u007f]/.test(key.trim())) throw new Error('API Key 格式无效');
    const sameConnection = current && current.provider === config.provider && current.baseUrl === config.baseUrl && current.auth === config.auth;
    const reuse = sameConnection && !input.clearKey && !key.trim();
    return { key: config.auth === 'none' ? '' : key.trim(), secretId: reuse ? current.secretId : undefined, envName: reuse ? current.envName : undefined };
  }

  async probe(input, discover) {
    const current = input.id ? this.profile(input.id) : null;
    const config = connection(input);
    const { key, secretId, envName } = this.credentials(input, current, config);
    config.key = config.auth === 'none' ? '' : key || (secretId && this.readSecret(secretId)) || (envName && process.env[envName]) || '';
    if (discover) return fetchModels(config, AbortSignal.timeout(16_000));
    config.model = setting(input.model, '模型 ID', 200);
    config.effort = effectiveEffort(config, input);
    const result = await sample(config, {
      instructions: 'Reply briefly.',
      history: [{ kind: 'user', content: [{ type: 'text', text: 'Reply with OK.' }] }],
      tools: [], signal: AbortSignal.timeout(25_000), onText() {},
    });
    if (!result.text.trim()) throw new Error('接口已响应，但模型未返回文本');
    return { ok: true };
  }

  commit(next, retireSecret) {
    const previous = this.data;
    const router = this.store.state.routerSelection;
    if (router && !next.profiles.some(p => p.id === router.profileId && p.models.includes(router.model))) {
      delete this.store.state.routerSelection;
    }
    this.store.state.modelSettings = next;
    try { this.store.save(); }
    catch (error) {
      this.store.state.modelSettings = previous;
      this.store.state.routerSelection = router;
      throw error;
    }
    if (retireSecret) {
      try { this.writeSecret(retireSecret, ''); }
      catch (error) { console.error('无法清理旧模型凭据', error.code); }
    }
    this.notify();
    return this.overview();
  }

  save(input) {
    const existing = input.id ? this.profile(input.id) : null;
    const name = setting(input.name, '供应商名称', 100);
    const config = connection(input);
    if (!Array.isArray(input.models) || !input.models.length || input.models.length > 200) throw new Error('请填写 1 至 200 个模型 ID');
    const models = [...new Set(input.models.map(model => setting(model, '模型 ID', 200)))];
    const model = setting(input.model ?? models[0], '默认模型 ID', 200);
    if (!models.includes(model)) throw new Error('请选择该供应商下的默认模型');
    const contextWindows = Object.fromEntries(Object.entries(input.contextWindows ?? existing?.contextWindows ?? {}).filter(([id]) => models.includes(id)));
    for (const size of Object.values(contextWindows)) {
      if (!Number.isSafeInteger(size) || size < 1024 || size > 100000000) throw new Error('上下文窗口须为 1,024 至 100,000,000 之间的整数');
    }
    const effort = input.effort ?? '';
    if (!efforts.includes(effort)) throw new Error('推理强度无效');
    const { profiles, defaultSelection } = this.data;
    if (!existing && profiles.length >= 100) throw new Error('最多可添加 100 个供应商配置');
    const { key, secretId, envName } = this.credentials(input, existing, config);
    const newSecret = key ? 'model-' + randomUUID() : undefined;
    const profile = {
      id: existing?.id ?? randomUUID(), name, ...config, models, model, contextWindows,
      effort: config.provider === 'anthropic' ? '' : effort, secretId: newSecret ?? secretId, envName,
    };
    const useDefault = !defaultSelection || input.makeDefault ||
      (defaultSelection.profileId === profile.id && (model !== existing?.model || !models.includes(defaultSelection.model)));
    const nextDefault = useDefault ? { profileId: profile.id, model } : defaultSelection;
    const nextProfiles = existing ? profiles.map(item => item === existing ? profile : item) : [...profiles, profile];
    if (newSecret) this.writeSecret(newSecret, key);
    try {
      return this.commit({ profiles: nextProfiles, defaultSelection: nextDefault }, existing?.secretId !== profile.secretId ? existing?.secretId : undefined);
    } catch (error) {
      if (newSecret && this.data.profiles !== nextProfiles) this.writeSecret(newSecret, '');
      throw error;
    }
  }

  setDefault(input) {
    return this.commit({ ...this.data, defaultSelection: this.selection(input) });
  }

  remove(id) {
    const entry = this.profile(id);
    const profiles = this.data.profiles.filter(profile => profile !== entry);
    const defaultSelection = this.data.defaultSelection?.profileId === id ? null : this.data.defaultSelection;
    return this.commit({ profiles, defaultSelection }, entry.secretId);
  }
}
