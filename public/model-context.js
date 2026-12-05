// Published API limits. Keep exact model and snapshot IDs together with their source.
const catalog = new Map();
function register(ids, window, source, options = {}) {
  for (const id of ids.split(' ')) catalog.set(id, { window, source, ...options });
}

const openai = 'https://developers.openai.com/api/docs/models/';
for (const id of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra',
  'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
  register(id, 1050000, openai + id, { maxInput: 922000 });
}
register('gpt-5.5 gpt-5.5-2026-04-23', 1050000, openai + 'gpt-5.5');
register('gpt-5.4 gpt-5.4-2026-03-05', 1050000, openai + 'gpt-5.4');
for (const id of ['gpt-5.4-mini', 'gpt-5.4-nano']) {
  register(id + ' ' + id + '-2026-03-17', 400000, openai + id, { maxInput: 272000 });
}
register('gpt-4o gpt-4o-2024-08-06', 128000, openai + 'gpt-4o');
register('gpt-4.1 gpt-4.1-2025-04-14', 1047576, openai + 'gpt-4.1');
register('gpt-5.4-pro gpt-5.4-pro-2026-03-05', 1050000, openai + 'gpt-5.4-pro');
register('gpt-5.5-pro gpt-5.5-pro-2026-04-23', 1050000, openai + 'gpt-5.5-pro');
register('gpt-5.3-codex', 400000, openai + 'gpt-5.3-codex', { maxInput: 272000 });
register('gpt-5.2-codex', 400000, openai + 'gpt-5.2-codex', { maxInput: 272000 });
register('gpt-5.2 gpt-5.2-2025-12-11', 400000, openai + 'gpt-5.2');
register('gpt-5.2-pro gpt-5.2-pro-2025-12-11', 400000, openai + 'gpt-5.2-pro');
register('gpt-5.1 gpt-5.1-2025-11-13', 400000, openai + 'gpt-5.1');
register('gpt-5.1-codex', 400000, openai + 'gpt-5.1-codex');
register('gpt-5.1-codex-max', 400000, openai + 'gpt-5.1-codex-max');
register('gpt-5-codex', 400000, openai + 'gpt-5-codex', { maxInput: 272000 });
register('gpt-5 gpt-5-2025-08-07', 400000, openai + 'gpt-5', { maxInput: 272000 });
register('gpt-5-mini gpt-5-mini-2025-08-07', 400000, openai + 'gpt-5-mini', { maxInput: 272000 });
register('gpt-5-nano gpt-5-nano-2025-08-07', 400000, openai + 'gpt-5-nano', { maxInput: 272000 });
register('gpt-4.1-mini gpt-4.1-mini-2025-04-14', 1047576, openai + 'gpt-4.1-mini');
register('gpt-4.1-nano gpt-4.1-nano-2025-04-14', 1047576, openai + 'gpt-4.1-nano');
register('gpt-4o-mini gpt-4o-mini-2024-07-18', 128000, openai + 'gpt-4o-mini');
register('o3 o3-2025-04-16', 200000, openai + 'o3');
register('o4-mini o4-mini-2025-04-16', 200000, openai + 'o4-mini');

const claude = 'https://platform.claude.com/docs/en/about-claude/models/overview';
const claudeTrigger = { threshold: 150000, policySource: 'https://platform.claude.com/docs/en/build-with-claude/compaction-threshold' };
register('claude-fable-5-2 claude-mythos-5-2 claude-fable-5-1 claude-mythos-5-1 claude-fable-5 claude-mythos-5 claude-opus-5-5 claude-opus-5 claude-sonnet-5-5 claude-sonnet-5 claude-haiku-5-5 claude-opus-4-8 claude-opus-4-7 claude-opus-4-6 claude-sonnet-4-6', 1000000, claude, claudeTrigger);
register('claude-haiku-4-5 claude-haiku-4-5-20251001', 200000, claude, claudeTrigger);
register('claude-opus-4-5 claude-sonnet-4-5', 200000, claude);
const kimi = 'https://platform.kimi.ai/docs/pricing/chat';
register('kimi-k3 kimi-k3.1-pro kimi-k3.1-pro-highspeed', 1048576, kimi);
register('kimi-k2.7-code kimi-k2.7-code-highspeed kimi-k2.6 kimi-k2.5', 262144, kimi);
register('deepseek-flash deepseek-v4-pro deepseek-v4-flash deepseek-v4-flash-vision-exp', 1048576, 'https://api-docs.deepseek.com/quick_start/pricing');
register('deepseek-ai/DeepSeek-V4-Flash', 1048576, 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/blob/main/config.json');
register('MiniMax-M3.1-Flash MiniMax-M3', 1000000, 'https://platform.minimax.io/docs/api-reference/text-anthropic-api');
register('grok-4.7 grok-4.5', 500000, 'https://docs.x.ai/developers/models');
register('LongCat-2.0', 262144, 'https://huggingface.co/meituan-longcat/LongCat-2.0/blob/main/config.json');
register('Ling-2.6-1T', 262144, 'https://huggingface.co/inclusionAI/Ling-2.6-1T/blob/main/config.json');

export function validTokens(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function contextLimits(config) {
  const official = catalog.get(config.model);
  const reported = config.reportedLimits;
  const window = official?.window ?? reported?.window ?? config.contextWindow ?? null;
  const source = official?.source ?? (reported?.window ? '供应商模型接口' : window ? '手动配置' : '未公布');
  // A deployment may enforce a smaller input budget than the model's published total window.
  const routeWindow = Math.min(window ?? Infinity, reported?.window ?? Infinity);
  const requestedOutput = config.provider === 'anthropic' ? anthropicOutputBudget(routeWindow) : 0;
  const budget = Math.min(routeWindow - requestedOutput, official?.maxInput ?? Infinity, reported?.maxInput ?? Infinity);
  const threshold = Math.min(reported?.threshold ?? Infinity, official?.threshold ?? Infinity);
  const limit = Math.max(1, Math.min(budget, threshold));
  const rule = threshold <= budget && Number.isFinite(threshold)
    ? (threshold === reported?.threshold ? '供应商压缩阈值' : '官方默认压缩阈值')
    : Number.isFinite(budget) ? '可用输入上限' : '接口报告超限时压缩';
  return { window, source, rule, limit: Number.isFinite(limit) ? limit : null, policySource: official?.policySource };
}

export function anthropicOutputBudget(window) {
  return Math.max(1, Math.min(8192, Math.floor(window / 4)));
}
