import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
import { dispatchEvent, GatewayOp as op } from '@tencent-connect/qqbot-nodejs/protocol';

const wxHost = 'https://ilinkai.weixin.qq.com';
const wxVersion = '2.4.10';
const required = value => typeof value === 'string' && value.length > 0;

export class ChannelError extends Error {
  constructor(message, { reauthorize = false, retryAfter = 0 } = {}) {
    super(message);
    Object.assign(this, { reauthorize, retryAfter });
  }
}

function platformUrl(value, protocol, domain) {
  const url = new URL(value);
  if (url.protocol !== protocol || url.username || url.password || url.port ||
      !(url.hostname === domain || url.hostname.endsWith('.' + domain))) throw new ChannelError('平台返回的连接地址无效');
  return url;
}

async function jsonRequest(url, { signal, headers, body, timeout = 20000 }) {
  const response = await fetch(url, { method: body ? 'POST' : 'GET', redirect: 'error', headers,
    body: body && JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
  if (!response.ok) {
    const data=await response.json().catch(()=>null);
    const code=Number.isSafeInteger(data?.code) ? '（平台错误码 '+data.code+'）' : '';
    throw new ChannelError('平台接口返回 HTTP '+response.status+code,{reauthorize:[401,403].includes(response.status)});
  }
  // iLink serializes 64-bit message IDs as numbers. Preserve the wire value before rounding.
  return JSON.parse(await response.text(), (key, value, context) =>
    key === 'message_id' && typeof value === 'number' ? context.source : value);
}

async function wxRequest(host, path, options) {
  const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '132106' };
  if (options.body) Object.assign(headers, { 'Content-Type': 'application/json', AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64') });
  if (options.token) headers.Authorization = 'Bearer ' + options.token;
  return jsonRequest(new URL('/ilink/bot/' + path, platformUrl(host, 'https:', 'weixin.qq.com')), { ...options, headers });
}

export async function loginWechat({ signal, showQR, status, verify }) {
  const qr = await wxRequest(wxHost, 'get_bot_qrcode?bot_type=3', { signal, body: { local_token_list: [] } });
  if (!required(qr.qrcode) || !required(qr.qrcode_img_content)) throw new ChannelError('微信暂时无法生成二维码，请重新连接');
  await showQR(qr.qrcode_img_content);
  let host = wxHost, code;
  while (!signal.aborted) {
    const path = 'get_qrcode_status?' + new URLSearchParams({ qrcode: qr.qrcode, ...(code && { verify_code: code }) });
    let result;
    try { result = await wxRequest(host, path, { signal, timeout: 35000 }); }
    catch (error) { if (error.name === 'TimeoutError') continue; throw error; }
    code = undefined;
    switch (result.status) {
      case 'confirmed':
        if (!required(result.bot_token) || !required(result.ilink_bot_id)) throw new ChannelError('微信未返回完整授权，请重新连接');
        return { id: result.ilink_bot_id, token: result.bot_token, owner: result.ilink_user_id,
          host: platformUrl(result.baseurl || host, 'https:', 'weixin.qq.com').origin };
      case 'scaned_but_redirect':
        host = platformUrl('https://' + result.redirect_host, 'https:', 'weixin.qq.com').origin;
        break;
      case 'need_verifycode': code = await verify(); break;
      case 'scaned': status('confirming'); break;
      case 'wait': break;
      case 'expired': throw new ChannelError('二维码已过期，请重新连接');
      case 'binded_redirect': throw new ChannelError('微信提示已绑定，请在手机上确认机器人绑定后重新扫码');
      case 'verify_code_blocked': throw new ChannelError('微信暂时限制了配对码验证，请稍后重新连接');
      default: throw new ChannelError('微信未能确认本次授权，请重新连接');
    }
    await delay(1000, undefined, { signal });
  }
  signal.throwIfAborted();
}

export async function receiveWechat(credentials, { signal, cursor, deliver, status }) {
  let timeout = 40000;
  while (!signal.aborted) {
    let result;
    try {
      result = await wxRequest(credentials.host, 'getupdates', { signal, token: credentials.token, timeout,
        body: { get_updates_buf: cursor || '', base_info: { channel_version: wxVersion, bot_agent: 'SuperAgent/0.3' } } });
    } catch (error) { if (error.name === 'TimeoutError') continue; throw error; }
    if (result.ret || result.errcode) {
      if ([result.ret, result.errcode].includes(-14)) throw new ChannelError('微信授权已过期，请重新扫码', { reauthorize: true });
      throw new ChannelError('微信暂时无法同步消息');
    }
    const messages = [];
    for (const m of result.msgs ?? []) {
      if (m.message_type !== 1 || (credentials.owner && m.from_user_id !== credentials.owner)) continue;
      const text = (m.item_list ?? []).map(i => i.text_item?.text || i.voice_item?.text || '').filter(Boolean).join('\n');
      if (!text.trim()) continue;
      const id = m.message_id || m.client_id || createHash('sha256').update(JSON.stringify([m.from_user_id,m.create_time_ms,m.seq,text])).digest('hex');
      messages.push({ id: String(id), text, at: m.create_time_ms, reply:m.context_token && m.from_user_id ? {to:m.from_user_id,context:m.context_token} : undefined });
    }
    cursor = result.get_updates_buf || cursor;
    deliver(messages, cursor);
    status('online');
    if (result.longpolling_timeout_ms > 0) timeout = Math.min(120000, result.longpolling_timeout_ms + 5000);
    if (!messages.length) await delay(250, undefined, { signal });
  }
}

export function loginQQ({ signal, showQR }) {
  return new Promise((resolve, reject) => {
    startQrConnect({
      onQrDisplayed: url => { void showQR(url).catch(reject); },
      onFailure: () => reject(new ChannelError('QQ 绑定失败，请检查网络后重新连接')),
      onSuccess: ([cred]) => {
        if (!required(cred?.appId) || !required(cred?.appSecret)) return reject(new ChannelError('QQ 未返回完整授权，请重新连接'));
        resolve({ id: cred.appId, secret: cred.appSecret, owner:cred.userOpenid });
      },
    }, { signal, displayQrCodeToConsole: false, source: 'super-agent' });
  });
}

// Persist the gateway sequence together with each incoming event, so a resumed
// socket cannot acknowledge a message ahead of its durable inbox entry.
export function qqSocket(ws, token, account, { signal, cursor, deliver, status }) {
  return new Promise((resolve, reject) => {
    let session = cursor?.session, seq = cursor?.seq, acknowledged = true, heartbeat, finished = false;
    const handshake = setTimeout(() => end(new ChannelError('QQ 网关连接超时')), 30000);
    const abort = () => end(signal.reason);
    function end(error) {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      clearTimeout(handshake);
      signal.removeEventListener('abort', abort);
      ws.onclose = ws.onerror = ws.onmessage = null;
      ws.close();
      reject(error);
    }
    function send(code, data) { ws.send(JSON.stringify({ op: code, d: data })); }
    ws.onmessage = event => {
      try {
        const { op: code, d, t, s } = JSON.parse(event.data);
        switch (code) {
          case op.HELLO:
            if (!Number.isSafeInteger(d.heartbeat_interval) || d.heartbeat_interval < 500) throw new Error('invalid heartbeat');
            if (session && seq != null) send(op.RESUME, { token: 'QQBot ' + token, session_id: session, seq });
            else send(op.IDENTIFY, { token: 'QQBot ' + token, intents: 1 << 25, shard: [0, 1] });
            clearInterval(heartbeat);
            heartbeat = setInterval(() => {
              if (!acknowledged) return end(new ChannelError('QQ 网关心跳超时'));
              try { send(op.HEARTBEAT, seq ?? null); acknowledged = false; } catch (error) { end(error); }
            }, d.heartbeat_interval);
            break;
          case op.HEARTBEAT_ACK: acknowledged = true; break;
          case op.INVALID_SESSION:
            if (!d) deliver([], null);
            end(new ChannelError('QQ 正在恢复会话'));
            break;
          case op.RECONNECT: end(new ChannelError('QQ 网关请求重连')); break;
          case op.DISPATCH: {
            const messages = [];
            const event = dispatchEvent(t, d, account);
            if (event.action === 'ready') session = event.sessionId;
            if (['ready','resumed'].includes(event.action)) { clearTimeout(handshake); status('online'); }
            if (event.action === 'message' && ['C2C_MESSAGE_CREATE','GROUP_AT_MESSAGE_CREATE'].includes(t)) {
              const m = event.msg;
              if (!m.senderIsBot && required(m.messageId) && m.content?.trim()) {
                messages.push({ id: m.messageId, at: Date.parse(m.timestamp), text: m.content, reply:{group:t==='GROUP_AT_MESSAGE_CREATE',to:t==='GROUP_AT_MESSAGE_CREATE' ? m.groupOpenid : m.senderId, messageId:m.messageId} });
              }
            }
            if (s != null) seq = s;
            deliver(messages, session ? { session, seq } : null);
            break;
          }
        }
      } catch (error) { end(error); }
    };
    ws.onclose = ({ code }) => {
      try {
        if ([4006,4007,4009].includes(code)) deliver([], null);
        end(new ChannelError('QQ 网关已断开（' + code + '）', { reauthorize: [4914,4915].includes(code), retryAfter: code === 4008 ? 60000 : 0 }));
      } catch (error) { end(error); }
    };
    ws.onerror = () => end(new ChannelError('QQ 网关连接失败'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

async function qqAccess({id,secret},signal) {
  const auth = await jsonRequest('https://bots.qq.com/app/getAppAccessToken', { signal,
    headers: { 'Content-Type': 'application/json' }, body: { appId: id, clientSecret: secret } });
  if (!required(auth.access_token)) throw new ChannelError('QQ 无法签发令牌，请检查机器人授权', { reauthorize: true });
  return auth.access_token;
}

export async function receiveQQ(credentials, context) {
  const {signal}=context;
  const token=await qqAccess(credentials,signal);
  const gateway = await jsonRequest('https://api.sgroup.qq.com/gateway', { signal,
    headers: { Authorization: 'QQBot ' + token } });
  signal.throwIfAborted();
  const ws = new WebSocket(platformUrl(gateway.url, 'wss:', 'qq.com'));
  await qqSocket(ws, token, credentials.id, context);
}

export async function replyWechat(credentials,target,text,key,signal) {
  if (!required(target.to) || !required(target.context) || (credentials.owner && target.to!==credentials.owner)) throw Error('原微信消息缺少有效回复地址');
  const result=await wxRequest(credentials.host,'sendmessage',{signal,token:credentials.token,body:{
    msg:{to_user_id:target.to,from_user_id:'',client_id:'sa-'+key,message_type:2,message_state:2,context_token:target.context,
      item_list:[{type:1,text_item:{text}}]},base_info:{channel_version:wxVersion}
  }});
  if (result.ret || result.errcode) throw Error('微信未接受回复，请检查原会话授权');
}

export async function replyQQ(credentials,target,text,key,signal) {
  if (!required(target.to) || !required(target.messageId) || !/^[a-zA-Z0-9_-]+$/.test(target.to)) throw Error('缺少原 QQ 消息的回复地址');
  const token=await qqAccess(credentials,signal);
  const url='https://api.sgroup.qq.com/v2/'+(target.group?'groups/':'users/')+target.to+'/messages';
  // Keep the wire sequence stable on replay and distinct across replies to this message.
  // Legacy clients always used 1 for the foreground answer and 2 for its follow-up.
  const seq=target.ownerOnly ? 3+(createHash('sha256').update(key).digest().readUInt16BE(0)+(target.seq??1)-1)%65533 : target.seq??1;
  const result=await jsonRequest(url,{signal,headers:{Authorization:'QQBot '+token,'Content-Type':'application/json'},
    body:{content:text,msg_type:0,...(target.proactive && target.ownerOnly && !target.group ? {} : {msg_id:target.messageId,msg_seq:seq})}});
  if (!required(result.id)) throw Error('QQ 未确认接受回复');
}

export const messagingPlatforms = {
  wechat: { login: loginWechat, reply:replyWechat, receive: receiveWechat },
  qq: { login: loginQQ, reply:replyQQ, receive: receiveQQ },
};
