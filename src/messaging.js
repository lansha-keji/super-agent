import {randomBytes} from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { ChannelError, messagingPlatforms } from './messaging-platforms.js';

export class Messaging {
  constructor({ inbox, readSecret, writeSecret, hasSecret, platforms = messagingPlatforms }) {
    Object.assign(this, { inbox, readSecret, writeSecret, platforms });
    this.channels = new Map();
    for (const channel of Object.keys(platforms)) {
      this.channels.set(channel, { phase: 'offline' });
      if (hasSecret('inbox-' + channel)) this.connect(channel, true);
    }
  }

  state(channel) {
    if (!this.channels.has(channel)) throw Error('请选择微信或 QQ');
    return this.channels.get(channel);
  }

  overview() {
    const qq=this.channels.get('qq');
    if (qq?.ownerCode && Date.now()>=qq.codeExpires) delete qq.ownerCode;
    const channels = Object.fromEntries([...this.channels].map(([channel, { phase, qr, error, ownerCode, ownerBound }]) => [channel, { phase, qr, error, ownerCode, ownerBound }]));
    return { channels, ...this.inbox.pending(), important: this.inbox.list() };
  }

  issueOwnerCode() {
    const entry=this.state('qq');
    if (!entry.controller || entry.ownerBound===undefined) throw Error('请先连接 QQ 机器人');
    entry.ownerCode=randomBytes(8).toString('hex');
    entry.codeExpires=Date.now()+10*60000;
  }

  connectionTool(show, showWindows, showRepair) {
    return {
      name:'connect_messaging', label:'打开消息连接面板',
      description:'Start the desktop WeChat or QQ bot pairing flow for the user. Interpret the current request using prior conversation, including nicknames and follow-up confirmations. Call directly for a clear request to set up receiving bot messages. For a capability question, example, or negated request, answer conversationally. If the intended platform is unclear, ask which one. Use mode local_window when asked to watch messages in the Mac QQ or WeChat apps, including sent or group messages. For requests to monitor WeChat or QQ, open the conversation picker first and ask which chats or groups to monitor. The user may select one, several or all listed chats. Use mode feedback_repair to set up automatic investigation, local fixes and replies to incoming fault reports. Otherwise use bot mode for QR pairing.',
      parameters:{type:'object',additionalProperties:false,required:['channels'],properties:{
        mode:{type:'string',enum:['bot','local_window','feedback_repair']},
        channels:{type:'array',minItems:1,maxItems:2,items:{type:'string',enum:['wechat','qq']}},
      }},
      run:({channels,mode='bot'},{signal})=>{
        signal.throwIfAborted();
        if (!Array.isArray(channels) || !channels.length || channels.length>2 || channels.some(c=>!this.channels.has(c))) throw Error('请选择微信或 QQ');
        if (mode==='feedback_repair') { showRepair(); return '已打开来信自动修复设置。'; }
        if (mode==='local_window') {
          showWindows([...new Set(channels)]);
          return '请问要监测哪些对话或群聊？已打开对应平台的选择列表，用户可选择一个、多个或全部列出的对话，再应用范围。';
        }
        if (mode!=='bot') throw Error('未知的连接模式');
        const phases = {};
        for (const channel of new Set(channels)) {
          this.connect(channel);
          phases[channel] = this.state(channel).phase;
        }
        show(Object.keys(phases));
        return JSON.stringify({phases, panel:'opened', info:'Only online means connected. Follow the live authorization status in the panel.'});
      },
    };
  }

  connect(channel, restore = false) {
    const previous = this.state(channel);
    if (previous.controller) return;
    const controller = new AbortController();
    const entry = { phase: 'connecting', controller };
    this.channels.set(channel, entry);
    void this.run(channel, entry, restore).catch(error => {
      if (controller.signal.aborted) return;
      this.channels.set(channel, { phase: 'error', error: error instanceof ChannelError ? error.message : '连接失败，请检查网络后重新连接' });
    }).finally(() => controller.abort());
  }

  async run(channel, entry, restore) {
    const signal = entry.controller.signal;
    const secretKey = 'inbox-' + channel;
    const adapter = this.platforms[channel];
    const cached = this.readSecret(secretKey);
    let credentials = cached && JSON.parse(cached);
    if (!credentials) {
      if (restore) throw new ChannelError('请重新扫码授权');
      const loginSignal = AbortSignal.any([signal, AbortSignal.timeout(5 * 60000)]);
      const status = phase => { loginSignal.throwIfAborted(); entry.phase = phase; };
      const showQR = async url => {
        const image = await QRCode.toDataURL(url, { width: 224, margin: 4 });
        status('qr'); entry.qr = image;
      };
      const verify = () => new Promise((resolve, reject) => {
        status('code');
        const onAbort = () => reject(loginSignal.reason);
        loginSignal.addEventListener('abort', onAbort, { once: true });
        entry.submitCode = value => { loginSignal.removeEventListener('abort', onAbort); delete entry.submitCode; entry.phase = 'confirming'; resolve(value); };
      });
      try {
        credentials = await adapter.login({ signal: loginSignal, status, showQR, verify });
        loginSignal.throwIfAborted();
      } catch (error) {
        if (loginSignal.aborted && !signal.aborted) throw new ChannelError('本次扫码已过期，请重新连接');
        throw error;
      }
      this.writeSecret(secretKey, JSON.stringify(credentials));
    }
    delete entry.qr;
    if (channel==='qq') {
      entry.ownerBound=Boolean(credentials.owner);
      if (!credentials.owner) this.issueOwnerCode();
    }
    entry.phase = 'syncing';
    let attempts = 0;
    while (!signal.aborted) {
      const status = phase => { signal.throwIfAborted(); entry.phase = phase; delete entry.error; attempts = 0; };
      try {
        await adapter.receive(credentials, { signal, cursor: this.inbox.cursor(channel, credentials.id), status,
          deliver: (messages, cursor) => {
            signal.throwIfAborted();
            if (channel==='qq') for (const m of messages) {
              if (m.reply?.group!==false || !m.reply.to) {
                if (/^绑定\s+[a-f0-9]{16}$/i.test(m.text.trim())) {
                  if (entry.ownerCode && m.text.trim()==='绑定 '+entry.ownerCode) this.issueOwnerCode();
                  m.text='';
                }
                continue;
              }
              if (entry.ownerCode && Date.now()<entry.codeExpires && m.text.trim()==='绑定 '+entry.ownerCode) {
                const bound={...credentials,owner:m.reply.to};
                this.writeSecret(secretKey,JSON.stringify(bound));
                if (credentials.owner && credentials.owner!==bound.owner) this.inbox.qqDialog?.disconnect();
                credentials=bound;entry.ownerBound=true;delete entry.ownerCode;
                m.text='已从 QQ 绑定我的 Super Agent。请简短确认可以接收任务。';
              } else if (/^绑定\s+[a-f0-9]{16}$/i.test(m.text.trim())) {
                m.text='';continue;
              }
              if (m.reply.to===credentials.owner) m.ownerCommand=true;
            }
            this.inbox.receive(channel, credentials.id, messages, cursor);
          } });
        signal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        if (error.reauthorize) { this.writeSecret(secretKey, ''); this.inbox.disconnect(channel); throw error; }
        entry.phase = 'retrying';
        entry.error = error instanceof ChannelError ? error.message : '同步暂时中断，正在重试';
        attempts++;
        await delay(Math.max(error.retryAfter || 0, Math.min(60000, 1500 * 2 ** Math.min(attempts, 6))), undefined, { signal });
      }
    }
  }

  async reply(channel,account,target,text,key,signal) {
    const active=this.channels.get(channel);
    const cached=active?.controller && this.readSecret('inbox-'+channel);
    if (!cached) throw Error('原机器人已断开');
    const credentials=JSON.parse(cached);
    if (credentials.id!==account) throw Error('原机器人授权已更换');
    if (target.ownerOnly && credentials.owner!==target.to) throw Error('QQ 私聊绑定已更换');
    await this.platforms[channel].reply(credentials,target,text,key,AbortSignal.any([signal,active.controller.signal]));
  }

  verify(channel, code) {
    const entry = this.state(channel);
    if (!entry.submitCode || !/^\d{1,12}$/.test(code) || typeof code !== 'string') throw Error('请输入手机上显示的配对数字');
    entry.submitCode(code);
  }

  disconnect(channel) {
    const entry = this.state(channel);
    this.writeSecret('inbox-' + channel, '');
    entry.controller?.abort();
    this.channels.set(channel, { phase: 'offline' });
    this.inbox.disconnect(channel);
  }

  close() {
    for (const entry of this.channels.values()) entry.controller?.abort();
    this.inbox.close();
  }
}
