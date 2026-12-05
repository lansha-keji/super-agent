export const effortLabels = {low:'低', medium:'中', high:'高', xhigh:'极高', max:'最高'};
const basic = ['low', 'medium', 'high'];
const extended = [...basic, 'xhigh'];
const full = [...extended, 'max'];

// Shared by the composer and request builder so the displayed override is the one sent.
export function effortLevels(provider, model = '') {
  if (provider !== 'openai' && provider !== 'compatible') return [];
  const id = model.replace(/^openai\//i, '').toLowerCase();
  if (/^(?:gpt-6(?:[.-]|$)|gpt-5\.(?:5|6)(?:-|$))/.test(id)) return full;
  if (/^gpt-5\.(?:[234](?:-|$)|1-codex-max)/.test(id)) return extended;
  if (/^(?:gpt-5(?:[.-]|$)|o[134](?:-|$))/.test(id)) return basic;
  if (/^(?:gpt-4|gpt-3\.5|chatgpt-4)/.test(id)) return [];
  return provider === 'openai' ? basic : [];
}

export function modelCaption(id) {
  const match = /^gpt-(\d+(?:\.\d+)?)(?:-(sol|astra|terra|luna))?$/i.exec(id);
  if (!match) return id;
  const family = match[2]?.toLowerCase();
  return family ? match[1] + ' ' + family[0].toUpperCase() + family.slice(1) : match[1];
}

export function resolveModel(selection, globalDefault) {
  if (selection?.profileId) return selection;
  return globalDefault && {...globalDefault, ...selection};
}

export function effectiveEffort(profile, selected) {
  if (selected?.effort === '') return '';
  const levels = effortLevels(profile?.provider, selected?.model);
  return [selected?.effort, profile?.effort].find(effort => levels.includes(effort)) ?? '';
}
