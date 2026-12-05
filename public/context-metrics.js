export function usageMetrics(provider, usage, elapsedMs, estimated) {
  const count = n => Number.isFinite(n) && n >= 0 ? n : null;
  const u = usage || {};
  let input = count(u.input_tokens ?? u.prompt_tokens);
  if (provider === 'anthropic' && input !== null) input += (count(u.cache_creation_input_tokens) || 0) + (count(u.cache_read_input_tokens) || 0);
  const cached = count(u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? u.prompt_cache_hit_tokens);
  const output = count(u.output_tokens ?? u.completion_tokens);
  return { input, cached, output, estimated, used: input == null && estimated == null ? null : (input ?? estimated) + (output ?? 0),
    tps: output !== null && elapsedMs > 0 ? output * 1000 / elapsedMs : null };
}

export function cacheDisplay(current, previous) {
  const data=current?.pending ? previous : current;
  const prefix=current?.pending && data ? '上次 ' : '';
  if (!data || data.input == null || data.cached == null || !data.input) {
    return {label:current?.pending ? '计量中' : '—',hint:data ? '供应商未报告可计算的缓存用量' : '等待供应商返回用量'};
  }
  const percent=100*data.cached/data.input;
  const rate=percent>0 && percent<0.1 ? '<0.1' : String(Number(percent.toFixed(1)));
  return {label:prefix+rate+'%', hint:'最近一次已返回的请求 · 缓存读取 '+data.cached.toLocaleString()+' / 输入 '+data.input.toLocaleString()+' tokens'};
}
