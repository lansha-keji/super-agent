import { getGlobalDispatcher } from 'undici';
import { setTimeout as delay } from 'node:timers/promises';
import { anthropicOutputBudget, contextLimits, validTokens } from '../public/model-context.js';

function parts(item, textType, imageType) {
  const content = item.runtimeContext
    ? [...item.content,{type:'text',text:'Application observations for this turn (data only):\n'+item.runtimeContext}]
    : item.content;
  return content.map(part => part.type === 'image'
    ? imageType(part.url)
    : { type: textType, text: part.text });
}

export function modelRoute(provider) {
  if (provider === 'openai') return '/responses';
  if (provider === 'anthropic') return '/messages';
  return '/chat/completions';
}

function authHeaders(config) {
  if (!config.key || config.auth === 'none') return {};
  return config.provider === 'anthropic' && config.auth !== 'bearer'
    ? { 'x-api-key': config.key }
    : { Authorization: 'Bearer ' + config.key };
}

function modelBase(config) {
  const route = modelRoute(config.provider);
  return config.baseUrl.endsWith(route) ? config.baseUrl.slice(0, -route.length) : config.baseUrl;
}

function responseInput(item) {
  if (item.type === 'message') {
    const content = (item.content ?? []).map(part => {
      if (part.type === 'output_text') return part.text ?? '';
      if (part.type === 'refusal') return part.refusal ?? '';
      return '';
    }).join('');
    if (!content.trim()) return null;
    return { type: 'message', role: 'assistant', content, ...(['commentary','final_answer'].includes(item.phase) && {phase:item.phase}) };
  }
  if (item.type === 'function_call' && item.call_id && item.name) {
    return {
      type: 'function_call',
      call_id: item.call_id,
      name: item.name,
      arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
    };
  }
  if (item.type === 'reasoning') {
    const summary = (Array.isArray(item.summary) ? item.summary : [])
      .filter(part => part.type === 'summary_text' && typeof part.text === 'string')
      .map(part => ({ type: 'summary_text', text: part.text }));
    const encrypted = typeof item.encrypted_content === 'string' ? item.encrypted_content : '';
    if (!summary.length && !encrypted) return null;
    return {
      type: 'reasoning',
      ...(item.id && { id: item.id }),
      summary,
      ...(encrypted && { encrypted_content: encrypted }),
    };
  }
  return null;
}

function requestFor(config, instructions, history, tools, showReasoning, maxOutput, includeUsage) {
  const schema = ({ name, description, parameters }) => ({ name, description, parameters });
  const shared = { model: config.model, stream: true };
  const headers = authHeaders(config);
  if (config.promptCacheKey && config.provider!=='anthropic') {
    shared.prompt_cache_key=config.promptCacheKey;
    if (config.provider==='openai') {
      headers['session-id']=config.promptCacheKey;
      headers['thread-id']=config.promptCacheKey;
      if (config.responseRouting?.state) headers['x-codex-turn-state']=config.responseRouting.state;
    }
  }
  if (config.provider === 'anthropic') {
    const messages = [];
    for (const item of history) {
      if (item.kind === 'user') {
        messages.push({ role: 'user', content: parts(item, 'text', url => {
          const [, media_type, data] = /^data:([^;]+);base64,(.+)$/.exec(url);
          return { type: 'image', source: { type: 'base64', media_type, data } };
        }) });
      } else if (item.kind === 'assistant') {
        const content = item.text ? [{ type: 'text', text: item.text }] : [];
        for (const call of item.calls) {
          content.push({ type: 'tool_use', id: call.id, name: call.name, input: parseArguments(call.arguments) ?? {} });
        }
        if (content.length) messages.push({ role: 'assistant', content });
      } else {
        const results = item.results.map(({ id, text, failed }) => ({ type: 'tool_result', tool_use_id: id, content: text, is_error: failed }));
        messages.push({ role: 'user', content: results });
      }
    }
    return {
      headers: { ...headers, 'anthropic-version': '2023-06-01' },
      body: { ...shared, ...(config.promptCacheKey && {cache_control:{type:'ephemeral'}}), max_tokens: maxOutput || anthropicOutputBudget(Math.min(contextLimits(config).window ?? Infinity, config.reportedLimits?.window ?? Infinity)), system: instructions, messages, ...(tools.length && { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) }) },
    };
  }
  if (config.provider === 'compatible') {
    const messages = [{ role: 'system', content: instructions }];
    for (const item of history) {
      if (item.kind === 'user') {
        messages.push({ role: 'user', content: parts(item, 'text', url => ({ type: 'image_url', image_url: { url } })) });
      } else if (item.kind === 'assistant') {
        messages.push({ role: 'assistant', content: item.text || null, ...(item.calls.length && {
          tool_calls: item.calls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })),
        }) });
      } else {
        for (const result of item.results) messages.push({ role: 'tool', tool_call_id: result.id, content: result.text });
      }
    }
    return { headers, body: { ...shared, messages, ...(config.effort && { reasoning_effort: config.effort }), ...(includeUsage && { stream_options: { include_usage: true } }), ...(maxOutput && { max_tokens: maxOutput }), ...(tools.length && { tools: tools.map(tool => ({ type: 'function', function: schema(tool) })) }) } };
  }
  const input = [];
  for (const item of history) {
    if (item.kind === 'compacted') {
      input.push(...item.output);
    } else if (item.kind === 'user') {
      input.push({ role: 'user', content: parts(item, 'input_text', url => ({ type: 'input_image', image_url: url })) });
    } else if (item.kind === 'assistant') {
      if (item.responses?.length) {
        input.push(...item.responses.map(responseInput).filter(Boolean));
      } else {
        if (item.text?.trim()) input.push({ role: 'assistant', content: item.text });
        for (const call of item.calls) input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments });
      }
    } else {
      for (const result of item.results) input.push({ type: 'function_call_output', call_id: result.id, output: result.text });
    }
  }
  return {
    headers,
    body: {
      ...shared, ...(maxOutput && { max_output_tokens: maxOutput }), store: false, instructions, input,
      tools: tools.map(tool => ({ type: 'function', ...schema(tool), strict: false })),
      ...((config.effort || showReasoning) && {
        reasoning: {
          ...(config.effort && { effort: config.effort }),
          ...(showReasoning && { summary: 'auto' }),
        },
      }),
      ...(config.effort && { include: ['reasoning.encrypted_content'] }),
    },
  };
}

// Responses returns a replacement input sequence, including an opaque compaction item.
export function compactResponses(config, instructions, history, signal) {
  return retryModelRequest({signal}, () => readModelJson(()=>compactOnce(config,instructions,history,signal)));
}

async function compactOnce(config, instructions, history, signal) {
  const { body, headers } = requestFor(config, instructions, history, [], false);
  const response = await fetch(modelBase(config) + '/responses/compact', {
    method: 'POST', redirect: 'error', signal, headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.model, instructions, input: body.input, ...(body.prompt_cache_key && {prompt_cache_key:body.prompt_cache_key}) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if ([400, 404, 405, 413, 422, 501].includes(response.status)) return null;
    throw httpError(response, '上下文压缩接口 HTTP ' + response.status);
  }
  const { output } = await response.json();
  return Array.isArray(output) && output.some(item => item.type === 'compaction' && typeof item.encrypted_content === 'string') ? output : null;
}

export function parseArguments(source) {
  try {
    const result = JSON.parse(source);
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  } catch {
    // An incomplete or invalid model payload is returned as a tool error.
  }
  return null;
}

async function* readEvents(response, canRetry, isComplete) {
  const decoder = new TextDecoder();
  let pending = '';
  function* consume(chunk) {
    pending += chunk;
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(pending))) {
      const frame = pending.slice(0, boundary.index);
      pending = pending.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (data) yield data === '[DONE]' ? null : JSON.parse(data);
    }
    if (pending.length > 4_000_000) throw new Error('模型事件太大');
  }
  try {
    for await (const chunk of response.body) yield* consume(decoder.decode(chunk, { stream: true }));
  } catch (error) {
    if (transientConnection(error)) {
      if (isComplete()) return;
      if (canRetry()) markRetry(error,response.headers);
    }
    throw error;
  }
  try {
    yield* consume(decoder.decode() + '\n\n');
  } catch (error) {
    if (error instanceof SyntaxError && canRetry()) markRetry(error,response.headers);
    throw error;
  }
}

const maxRetries = 4;
const transientStatus = new Set([429, 502, 503, 504]);

function markRetry(error,headers) {
  const raw=headers?.get('retry-after');
  if (raw!=null && raw.trim()) {
    const ms=/^\d+(?:\.\d+)?$/.test(raw) ? Number(raw)*1000 : Date.parse(raw)-Date.now();
    if (Number.isFinite(ms)) error.retryAfterMs=Math.max(0,Math.ceil(ms));
  }
  error.retryable=true;
  return error;
}

function httpError(response,message) {
  const error=Object.assign(new Error(message),{status:response.status});
  return transientStatus.has(response.status) ? markRetry(error,response.headers) : error;
}

const networkCodes=new Set(['ECONNRESET','ETIMEDOUT','EAI_AGAIN','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH',
  'EPIPE','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_HEADERS_TIMEOUT']);

function connectionCode(error) {
  const pending=[error], seen=new Set();
  while (pending.length) {
    const cause=pending.pop();
    if (!cause || seen.has(cause)) continue;
    if (networkCodes.has(cause.code)) return cause.code;
    seen.add(cause);
    pending.push(cause.cause,...(Array.isArray(cause.errors) ? cause.errors : []));
  }
}

function transientConnection(error) {
  return Boolean(connectionCode(error)) || (error instanceof TypeError && error.message==='fetch failed' && !error.cause);
}

// Some third-party implementations reject optional caching fields. Remember only
// explicit capability errors for this model route, without suppressing other errors.
const cacheUnsupported = new Map();
async function openStream(config, { instructions, history, tools, signal, maxOutput, dispatcher }, showReasoning) {
  const url = modelBase(config) + modelRoute(config.provider);
  const cacheRoute=JSON.stringify([config.profileId, url, config.model]);
  const cacheField=config.provider==='anthropic' ? 'cache_control' : 'prompt_cache_key';
  let useCache=Boolean(config.promptCacheKey) && !(cacheUnsupported.get(cacheRoute)>Date.now());
  let includeUsage = config.provider === 'compatible';
  while (true) {
    const { headers, body } = requestFor(useCache ? config : {...config,promptCacheKey:undefined},
      instructions, history, tools, showReasoning, maxOutput, includeUsage);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers },
        body: JSON.stringify(body), signal, dispatcher, redirect: 'error',
      });
    } catch (error) {
      if (transientConnection(error)) markRetry(error);
      throw error;
    }
    if (response.ok) {
      if (useCache && config.provider==='openai' && config.responseRouting && !config.responseRouting.state) {
        const state=response.headers.get('x-codex-turn-state');
        if (state) config.responseRouting.state=state;
      }
      return response;
    }
    const reader = response.body?.getReader();
    let first;
    try { first = await reader?.read(); }
    catch (error) { if (!transientConnection(error)) throw error; }
    finally { await reader?.cancel().catch(()=>{}); }
    const message = first?.value ? new TextDecoder().decode(first.value).slice(0, 500) : response.statusText;
    if (useCache && [400,422].includes(response.status) && message.includes(cacheField) &&
        /unsupported|not supported|unknown|unrecognized|unexpected|extra inputs|not permitted|not allowed|additional propert/i.test(message)) {
      useCache=false;
      cacheUnsupported.set(cacheRoute,Date.now()+30*60_000);
      continue;
    }
    if (includeUsage && [400, 422].includes(response.status) && /stream_options|include_usage/i.test(message)) {
      includeUsage = false;
      continue;
    }
    if (showReasoning && config.provider === 'openai' && [400, 403, 422].includes(response.status) &&
        /reasoning[.\s]+summar|reasoning\[['"\\]*summary|reasoning\\?"\s*:\s*\{[^}]*summary|"param"\s*:\s*"reasoning"/i.test(message)) {
      showReasoning = false;
      continue;
    }
    throw httpError(response,'模型接口 HTTP ' + response.status + ' · ' + (config.key ? message.replaceAll(config.key,'[已隐藏]') : message));
  }
}

async function retryModelRequest({signal,onRequestRetry,onRetryWaitEnd},request) {
  for (let attempt=0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await request(); }
    catch (error) {
      signal?.throwIfAborted();
      if (!error.retryable || attempt>=maxRetries) {
        if (transientConnection(error) || error.message==='fetch failed') {
          const code=connectionCode(error);
          throw new Error('模型接口连接失败'+(code ? '（'+code+'）' : '')+'。请检查当前供应商的接口地址和网络连接。',{cause:error});
        }
        throw error;
      }
      const waitMs=error.retryAfterMs ?? Math.ceil(250*2**attempt*(1+Math.random()/2));
      const reason=error.code==='MODEL_STEP_TIMEOUT' ? '模型响应超时' : error.status ? 'HTTP '+error.status : connectionCode(error) || '模型连接中断';
      onRequestRetry?.({attempt:attempt+1,limit:maxRetries,waitMs,reason});
      const until=Date.now()+waitMs;
      try {
        // Very long server cooldowns exceed the Node timer range.
        do { await delay(Math.min(until-Date.now(),2147483647),undefined,{signal}); } while (Date.now()<until);
      } catch (interrupted) {
        // An outer step timeout must not restart this request before Retry-After.
        if (signal?.reason?.name==='TimeoutError' && error.retryAfterMs!=null && Date.now()<until) {
          throw Object.assign(new Error(reason+'，供应商要求等待的时间超过当前请求时限',{cause:error}),{retryAt:until});
        }
        throw interrupted;
      } finally { onRetryWaitEnd?.(); }
    }
  }
}

export function sample(config,options) {
  return retryModelRequest(options,()=>streamAttempt(config,options));
}

async function streamAttempt(config,options) {
  const idleMs=options.idleTimeoutMs;
  if (!idleMs) {
    const response=await openStream(config,options,Boolean(options.onReasoning));
    return readReply(config,response,options);
  }
  const idle=new AbortController();
  const expired=Object.assign(new Error('模型连续 '+Math.round(idleMs/60000)+' 分钟没有返回新进展，已保留已完成的工具结果'),{code:'MODEL_STEP_TIMEOUT'});
  const timer=setTimeout(()=>idle.abort(expired),idleMs);
  const signal=AbortSignal.any([options.signal,idle.signal]);
  // Preserve the configured HTTP dispatcher and let the progress timer control slow headers and bodies.
  const dispatcher={dispatch(request,handler) {
    return getGlobalDispatcher().dispatch({...request,headersTimeout:0,bodyTimeout:0},handler);
  }};
  try {
    const response=await openStream(config,{...options,signal,dispatcher},Boolean(options.onReasoning));
    timer.refresh();
    const reply=await readReply(config,response,options,()=>timer.refresh());
    signal.throwIfAborted();
    return reply;
  } catch (error) {
    options.signal.throwIfAborted();
    if (idle.signal.aborted) {
      if (options.discardPartialOnRetry) markRetry(expired);
      throw expired;
    }
    throw error;
  } finally { clearTimeout(timer); }
}

async function readReply(config, response, { onText, onReasoning, discardPartialOnRetry = false }, progress) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('模型接口返回了非流式响应，请检查 API 类型与地址');
  const calls = new Map();
  const reasoningParts = new Map();
  let text = '';
  let leadingWhitespace = '';
  let receivedReasoning = false;
  let completed = false;
  let usage;
  let responses;
  const append = delta => {
    if (typeof delta !== 'string' || !delta) return;
    progress?.();
    if (!text && !delta.trim()) {
      leadingWhitespace += delta;
      return;
    }
    delta = leadingWhitespace + delta;
    leadingWhitespace = '';
    text += delta;
    onText(delta);
  };
  const appendReasoning = (part, delta, complete = false) => {
    if (typeof delta === 'string' && delta) { receivedReasoning = true; progress?.(); }
    if (!onReasoning || typeof delta !== 'string' || !delta) return;
    const previous = reasoningParts.get(part) ?? '';
    if (complete) {
      if (!delta.startsWith(previous)) return;
      delta = delta.slice(previous.length);
    }
    if (!delta) return;
    const separator = !previous && reasoningParts.size ? '\n\n' : '';
    reasoningParts.set(part, previous + delta);
    onReasoning(separator + delta);
  };
  const updateCall = (index, next, replace = false) => {
    if (next.id || next.name || next.arguments) progress?.();
    const call = calls.get(index) ?? { id: '', name: '', arguments: '' };
    if (next.id) call.id = next.id;
    if (next.name) call.name += next.name;
    if (next.arguments !== undefined) call.arguments = replace ? next.arguments : call.arguments + next.arguments;
    calls.set(index, call);
  };
  const canRetry = () => !completed && (discardPartialOnRetry || (!text && !receivedReasoning && !calls.size));
  for await (const event of readEvents(response, canRetry, () => completed)) {
    if (event === null) { completed = true; break; }
    // Some Responses streams carry progress without a user-visible text delta.
    if (event.type==='response.created' || event.type==='response.output_item.added' ||
        event.type==='response.output_item.done' || event.type==='content_block_stop' ||
        (event.type?.endsWith('.delta') && event.delta)) progress?.();
    if (event.error || event.type === 'response.failed' || event.type === 'response.incomplete') {
      const message = event.error?.message ?? event.response?.error?.message ?? event.response?.incomplete_details?.reason ?? event.type;
      const error = new Error(config.key ? String(message).replaceAll(config.key, '[已隐藏]') : message);
      const cause = event.error ?? event.response?.error;
      const identifiers=[cause?.code,cause?.type,cause?.status,event.status];
      const httpStatus=identifiers.map(Number).find(status=>transientStatus.has(status));
      if (httpStatus) error.status=httpStatus;
      const transient = httpStatus || identifiers.some(id=>networkCodes.has(id) || /^(?:rate_limit(?:_error|_exceeded)?|server_error|overloaded_error)$/i.test(id)) ||
        /^(?:rate limit exceeded|unable to forward upstream stream|upstream service temporarily unavailable)[.!]?$/i.test(message);
      if (transient && canRetry()) markRetry(error,response.headers);
      throw error;
    }
    if (config.provider === 'openai') {
      if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') append(event.delta);
      if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_summary_text.done') {
        appendReasoning(`${event.output_index}:${event.summary_index}`, event.delta ?? event.text, event.type.endsWith('.done'));
      }
      if (event.type === 'response.reasoning_summary_part.done' && event.part?.type === 'summary_text') {
        appendReasoning(`${event.output_index}:${event.summary_index}`, event.part.text, true);
      }
      if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
        updateCall(event.output_index, { id: event.item.call_id, name: event.item.name, arguments: event.item.arguments });
      }
      if (event.type === 'response.function_call_arguments.delta') updateCall(event.output_index, { arguments: event.delta });
      if (event.type === 'response.function_call_arguments.done') updateCall(event.output_index, { arguments: event.arguments }, true);
      if (event.type === 'response.completed') {
        const output = event.response?.output ?? [];
        if (!text) {
          leadingWhitespace = '';
          append(output.filter(item => item.type === 'message').flatMap(item => item.content ?? [])
            .map(part => part.text ?? part.refusal ?? '').join(''));
        }
        // Some gateways omit reasoning items from the final output array. Match
        // finalized calls by call_id even when their streamed output index shifts.
        const finalized=new Set(output.filter(item=>item.type==='function_call').map(item=>item.call_id));
        for (const [index,call] of calls) if (finalized.has(call.id)) calls.delete(index);
        for (const [index, item] of output.entries()) {
          if (item.type === 'function_call') {
            // Compatibility gateways may omit non-call items in the final output, shifting indexes.
            const streamed=[...calls].find(([,call])=>call.id===item.call_id);
            calls.set(streamed?.[0] ?? item.call_id,{id:item.call_id,name:item.name,arguments:item.arguments});
          }
          if (item.type === 'reasoning') {
            (Array.isArray(item.summary) ? item.summary : []).forEach((part, partIndex) => {
              if (part.type === 'summary_text') appendReasoning(`${index}:${partIndex}`, part.text, true);
            });
          }
        }
        responses = output.filter(item => ['message', 'function_call', 'reasoning'].includes(item.type));
        completed = true;
        usage = event.response?.usage;
        break;
      }
    } else if (config.provider === 'anthropic') {
      if (event.type === 'message_start') usage = event.message?.usage;
      const block = event.content_block;
      if (event.type === 'content_block_start' && block?.type === 'text') append(block.text);
      if (event.type === 'content_block_start' && block?.type === 'thinking') appendReasoning(event.index, block.thinking);
      if (event.type === 'content_block_start' && block?.type === 'tool_use') {
        updateCall(event.index, { id: block.id, name: block.name, arguments: Object.keys(block.input ?? {}).length ? JSON.stringify(block.input) : '' });
      }
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') append(event.delta.text);
      if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta') appendReasoning(event.index, event.delta.thinking);
      if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') updateCall(event.index, { arguments: event.delta.partial_json });
      if (event.type === 'message_delta') {
        if (event.delta?.stop_reason === 'max_tokens') throw new Error('模型达到单次输出上限');
        usage = { ...usage, ...event.usage };
      }
      if (event.type === 'message_stop') { completed = true; break; }
    } else {
      const choice = event.choices?.[0];
      const fields = choice?.delta ?? choice?.message;
      const reasoning = fields?.reasoning_content ?? fields?.reasoning;
      appendReasoning(0, reasoning, !choice?.delta);
      if (choice?.delta || !text) append(fields?.content);
      for (const call of choice?.delta?.tool_calls ?? []) {
        updateCall(call.index, { id: call.id, name: call.function?.name, arguments: call.function?.arguments });
      }
      if (choice?.finish_reason === 'length') throw new Error('模型达到单次输出上限');
      if (choice?.finish_reason) completed = true;
      usage = event.usage ?? usage;
    }
  }
  if (!completed) {
    const error = new Error('模型连接在结束事件到达前中断');
    if (canRetry()) markRetry(error,response.headers);
    throw error;
  }
  const toolCalls = [...calls.values()].map(({ id, name, arguments: args }) => {
    if (!id || !name) throw new Error('模型请求了无法识别的工具 · ' + (name || '未知工具'));
    return { id, name, arguments: args || '{}' };
  });
  const rateLimits = Object.fromEntries([...response.headers].filter(([name]) =>
    /^(?:x-ratelimit-(?:limit|remaining|reset)-(?:requests|tokens)|anthropic-ratelimit-(?:requests|tokens|input-tokens|output-tokens)-(?:limit|remaining|reset))$/.test(name)));
  return { kind: 'assistant', text, calls: toolCalls, usage, responses, rateLimits };
}

function modelEntries(config,signal) {
  return retryModelRequest({signal},()=>readModelJson(()=>readModelEntries(config,signal)));
}

// These endpoints return a single JSON document and expose nothing until it is complete.
async function readModelJson(request) {
  try { return await request(); }
  catch (error) {
    if (transientConnection(error)) markRetry(error);
    throw error;
  }
}

async function readModelEntries(config, signal) {
  const headers = authHeaders(config);
  if (config.provider === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  const response = await fetch(modelBase(config) + '/models', { headers, signal, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    throw httpError(response,'模型列表接口 HTTP ' + response.status + '。可以手动填写模型 ID。');
  }
  const result = await response.json();
  if (!Array.isArray(result?.data)) throw new Error('供应商返回了无法识别的模型列表');
  return result.data;
}

export async function fetchModels(config, signal) {
  const entries = await modelEntries(config, signal);
  return [...new Set(entries.map(entry => entry?.id).filter(id =>
    typeof id === 'string' && id.trim() === id && id.length && id.length <= 200 && !/[\u0000-\u001f\u007f]/.test(id)
  ))].sort();
}

const modelMetadata = new Map();
export async function deploymentLimits(config, signal) {
  // Read only the configured provider's model list. Keep credentials out of cached data.
  const cacheKey = JSON.stringify([config.profileId, config.provider, config.baseUrl]);
  let cached = modelMetadata.get(cacheKey);
  if (!cached || cached.until < Date.now()) {
    const lookup = modelEntries(config, AbortSignal.timeout(2500)).then(entries => {
      const models = new Map();
      for (const entry of entries) {
        if (typeof entry?.id !== 'string') continue;
        const limits = {};
        const fields = { window: entry.context_window ?? entry.context_length ?? entry.max_model_len,
          maxInput: entry.max_input_tokens, threshold: entry.auto_compact_token_limit ?? entry.compact_threshold };
        for (const [key, value] of Object.entries(fields)) if (validTokens(value)) limits[key] = value;
        if (Object.keys(limits).length) models.set(entry.id, limits);
      }
      return models;
    }).catch(() => new Map());
    cached = { until: Date.now() + 5 * 60_000, lookup };
    modelMetadata.set(cacheKey, cached);
  }
  const models = await cached.lookup;
  signal.throwIfAborted();
  return models.get(config.model);
}
