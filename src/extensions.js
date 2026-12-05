import {pythonCommand, toolPath} from './tool-runtime.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export function endpoint(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('请填写 HTTPS 地址或本机 HTTP 地址');
  }
  return url;
}

function setting(value, label, max = 120) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(label + '格式无效');
  return value.trim();
}

function serverSettings(input) {
  if (!input || typeof input !== 'object') throw new Error('MCP 配置无效');
  const name = setting(input.name, '服务名称');
  if (input.type && !['http', 'stdio'].includes(input.type)) throw new Error('当前支持 stdio 和 Streamable HTTP');
  if (input.type === 'http' || input.url) return { name, url: endpoint(input.url).href, type: 'http' };
  const command = setting(input.command, '命令', 1_000);
  if (command.startsWith('-')) throw new Error('MCP 命令无效');
  const args = input.args ?? [];
  if (!Array.isArray(args) || args.length > 100 || args.some(arg => typeof arg !== 'string' || arg.length > 4_000 || arg.includes('\0'))) throw new Error('MCP 参数必须是字符串数组');
  const env = input.envNames ?? [];
  if (!Array.isArray(env) || env.length > 30 || env.some(key => typeof key !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key))) throw new Error('环境变量名无效');
  return { name, command, args, envNames: env, type: 'stdio' };
}

async function localEntry(root, path) {
  if (typeof path !== 'string' || isAbsolute(path)) throw new Error('插件路径必须相对于插件目录');
  const target = await realpath(resolve(root, path));
  const child = relative(root, target);
  if (child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) throw new Error('插件路径超出插件目录');
  return target;
}

async function readSmall(path, limit) {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new Error('插件文件不受支持或超出大小限制');
  return await readFile(path, 'utf8');
}

async function loadPlugin(folder) {
  const root = await realpath(folder);
  let manifest;
  for (const path of ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json']) {
    try { manifest = JSON.parse(await readSmall(await localEntry(root, path), 65_536)); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!manifest) throw new Error('目录中没有插件清单');
  const name = setting(manifest.name, '插件名称');
  const skills = [];
  const paths = Array.isArray(manifest.skills) ? manifest.skills : [manifest.skills ?? 'skills'];
  for (const path of paths.slice(0, 40)) {
    try {
      const location = await localEntry(root, path);
      const entries = (await stat(location)).isDirectory()
        ? (await readdir(location, { withFileTypes: true })).flatMap(entry => entry.isDirectory() ? [join(path, entry.name, 'SKILL.md')] : entry.name === 'SKILL.md' ? [join(path, entry.name)] : [])
        : [path];
      for (const file of entries.slice(0, 40 - skills.length)) {
        try {
          const text = await readSmall(await localEntry(root, file), 65_536);
          const skillName = text.match(/^name:\s*([^\r\n]+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') ?? file.split('/').at(-2);
          skills.push({ name: setting(skillName, '技能名称'), text });
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  let config = manifest.mcpServers ?? '.mcp.json';
  if (typeof config === 'string') {
    try { config = JSON.parse(await readSmall(await localEntry(root, config), 65_536)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; config = {}; }
  }
  const substitute = value => String(value).replaceAll('${CLAUDE_PLUGIN_ROOT}', root).replaceAll('${CODEX_PLUGIN_ROOT}', root);
  const servers = Object.entries(config?.mcpServers ?? config ?? {}).slice(0, 20).map(([name, value]) => serverSettings({
    name, type: value.type, url: value.url, command: value.command && substitute(value.command),
    args: Array.isArray(value.args) ? value.args.map(substitute) : value.args,
  }));
  if (new Set(skills.map(skill => skill.name)).size !== skills.length) throw new Error('插件包含同名技能');
  return { name, root, version: String(manifest.version ?? ''), description: String(manifest.description ?? '').slice(0, 1000), skills, servers };
}

export class Extensions {
  connections = new Map();
  constructor(store, { chooseFolder, readSecret, writeSecret, changed }) {
    Object.assign(this, { store, chooseFolder, readSecret, writeSecret, changed });
  }

  sources() {
    const { mcp, plugins } = this.store.state;
    return [...mcp, ...plugins.filter(plugin => plugin.enabled).flatMap(plugin => plugin.servers.map(server => ({ ...server, plugin: plugin.name })))];
  }

  overview() {
    const { plugins, mcp } = this.store.state;
    return {
      servers: mcp, pluginServers: this.sources().filter(server => server.plugin),
      plugins: plugins.map(({ skills, ...plugin }) => ({ ...plugin, skills: skills.map(skill => skill.name) })),
      skills: plugins.filter(plugin => plugin.enabled).flatMap(plugin => plugin.skills.map(skill => ({ id: plugin.id + ':' + skill.name, name: skill.name, plugin: plugin.name }))),
    };
  }

  saveServer(input) {
    const servers = this.store.state.mcp;
    const index = servers.findIndex(server => server.id === input.id);
    if (input.id && index < 0) throw new Error('MCP 服务不存在');
    if (index < 0 && servers.length >= 30) throw new Error('最多可添加 30 个 MCP 服务');
    const existing = servers[index];
    const server = { ...serverSettings(input), id: existing?.id ?? randomUUID(), enabled: input.enabled !== false };
    if (server.type === 'http' && input.token) {
      const token = setting(input.token, '令牌', 4000);
      if (/[\r\n]/.test(token)) throw new Error('令牌格式无效');
      this.writeSecret('mcp-' + server.id, token);
    } else if (existing && (existing.url !== server.url || input.clearToken)) {
      this.writeSecret('mcp-' + server.id, '');
    }
    if (existing) {
      this.close(existing.id);
      servers[index] = server;
    } else servers.push(server);
    this.changed();
    return this.overview();
  }

  async install() {
    const folder = await this.chooseFolder();
    if (!folder) return this.overview();
    if (this.store.state.plugins.length >= 20) throw new Error('最多可安装 20 个插件');
    const plugin = await loadPlugin(folder);
    if (this.store.state.plugins.some(entry => entry.name === plugin.name)) throw new Error('同名插件已安装，请先移除旧版本');
    this.store.state.plugins.push({
      ...plugin, id: randomUUID(), enabled: true,
      servers: plugin.servers.map(server => ({ ...server, id: randomUUID(), enabled: false })),
    });
    this.changed();
    return this.overview();
  }

  toggle(id, enabled) {
    const plugin = this.store.state.plugins.find(entry => entry.id === id);
    const target = plugin ?? this.store.state.mcp.find(entry => entry.id === id)
      ?? this.store.state.plugins.flatMap(entry => entry.servers).find(entry => entry.id === id);
    if (!target) throw new Error('扩展不存在');
    target.enabled = enabled === true;
    for (const server of plugin?.servers ?? [target]) this.close(server.id);
    this.changed();
    return this.overview();
  }

  remove(id) {
    const plugin = this.store.state.plugins.find(entry => entry.id === id);
    if (plugin) {
      for (const server of plugin.servers) this.close(server.id);
      this.store.state.plugins = this.store.state.plugins.filter(entry => entry.id !== id);
    } else {
      if (!this.store.state.mcp.some(server => server.id === id)) throw new Error('MCP 服务不存在');
      this.writeSecret('mcp-' + id, '');
      this.close(id);
      this.store.state.mcp = this.store.state.mcp.filter(entry => entry.id !== id);
    }
    this.changed();
    return this.overview();
  }

  skill(id) {
    for (const plugin of this.store.state.plugins.filter(entry => entry.enabled)) {
      for (const skill of plugin.skills) if (id === plugin.id + ':' + skill.name) return skill;
    }
    if (id) throw new Error('技能未安装或已停用');
    return null;
  }

  connection(server) {
    const present = this.connections.get(server.id);
    if (present) return present;
    const client = new Client({ name: 'Super Agent', version: '0.2.0' });
    const token = this.readSecret('mcp-' + server.id);
    const env = Object.fromEntries((server.envNames ?? []).map(name => [name, process.env[name]]).filter(([, value]) => value !== undefined));
    const path=toolPath(env.PATH);
    const transport = server.type === 'http'
      ? new StreamableHTTPClientTransport(endpoint(server.url), { requestInit: { redirect: 'error', headers: token ? { Authorization: 'Bearer ' + token } : {} } })
      : new StdioClientTransport({ command: pythonCommand(server.command,path), args: server.args, env: { ...env, PATH:path, PYTHONDONTWRITEBYTECODE:'1' }, stderr: 'ignore' });
    const pending = client.connect(transport, { timeout: 8_000 }).then(() => client, async error => {
      await client.close().catch(() => {});
      throw new Error('MCP 握手失败 · ' + (error.code ?? '请检查命令、地址或身份验证'));
    });
    this.connections.set(server.id, pending);
    const forget = () => { if (this.connections.get(server.id) === pending) this.connections.delete(server.id); };
    client.onclose = forget;
    void pending.catch(forget);
    return pending;
  }

  async listTools(server, signal) {
    const client = await this.connection(server);
    const tools = [];
    let cursor;
    for (let page = 0; page < 8; page++) {
      const result = await client.listTools({ cursor }, { signal, timeout: 8_000 });
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor || tools.length >= 50) break;
    }
    return tools.slice(0, 50);
  }

  async inspect(id) {
    const server = this.sources().find(entry => entry.id === id && entry.enabled);
    if (!server) throw new Error('请先启用 MCP 服务');
    const client = await this.connection(server);
    const options = { timeout: 8_000 };
    const caps = client.getServerCapabilities();
    const [tools, resources, prompts] = await Promise.all([
      caps?.tools ? this.listTools(server) : [],
      caps?.resources ? client.listResources({}, options).then(value => value.resources) : [],
      caps?.prompts ? client.listPrompts({}, options).then(value => value.prompts) : [],
    ]);
    return { tools: tools.map(({ name, description }) => ({ name, description })), resources, prompts };
  }

  async content({ id, uri, name, args }) {
    const server = this.sources().find(entry => entry.id === id && entry.enabled);
    if (!server) throw new Error('请先启用 MCP 服务');
    const client = await this.connection(server);
    const options = { timeout: 8_000 };
    if (uri) {
      const result = await client.readResource({ uri: setting(uri, '资源 URI', 2_000) }, options);
      return result.contents.map(item => item.text ?? '[二进制资源]').join('\n').slice(0, 32_000);
    }
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.values(args).some(value => typeof value !== 'string' || value.length > 4_000)) {
      throw new Error('提示参数必须为字符串');
    }
    const result = await client.getPrompt({ name: setting(name, '提示名称'), arguments: args }, options);
    return result.messages.map(({ role, content }) => role + ' · ' + (content.text ?? '[' + content.type + ']')).join('\n').slice(0, 32_000);
  }

  discoveryTools() {
    const str={type:'string'};
    const schema=(name,description,properties,required,run)=>({name,description,
      parameters:{type:'object',additionalProperties:false,properties,required},run});
    const serverFor=id=>{
      const server=this.sources().find(s=>s.enabled && s.id===id);
      if (!server) throw Error('MCP 服务不存在或已停用');
      return server;
    };
    const list=(name,method,capability)=>schema(name,
      'List enabled MCP servers if server is omitted. Supply a server ID and optional cursor for one page.',
      {server:str,cursor:str},[],async ({server,cursor},context)=>{
        if (!server) return JSON.stringify(this.sources().filter(s=>s.enabled).map(({id,name})=>({id,name})));
        const client=await this.connection(serverFor(server));
        if (!client.getServerCapabilities()?.[capability]) return '[]';
        const result=await client[method]({cursor},{signal:context.signal,timeout:8000});
        return JSON.stringify(result);
      });
    const access=async (id,tool,input,context)=>{
      const server=serverFor(id);
      if (!await context.approve({type:'mcp',server:server.name,tool,input})) throw Error('用户拒绝 MCP 调用');
      context.signal.throwIfAborted();
      return this.connection(serverFor(id));
    };
    return [
      list('list_mcp_tools','listTools','tools'),
      list('list_mcp_resources','listResources','resources'),
      list('list_mcp_resource_templates','listResourceTemplates','resources'),
      schema('read_mcp_resource','Read a discovered resource by server ID and URI.',{server:str,uri:str},['server','uri'],async ({server,uri},ctx)=>{
        const client=await access(server,'read_resource',{uri},ctx);
        const result=await client.readResource({uri},{signal:ctx.signal,timeout:45000});
        return JSON.stringify(result.contents.map(({text,uri,mimeType})=>({text,uri,mimeType})));
      }),
      schema('call_mcp_tool','Invoke a discovered MCP tool by its exact server ID, name and JSON arguments.',
        {server:str,name:str,arguments:{type:'object',additionalProperties:true}},['server','name','arguments'],async ({server,name,arguments:args},ctx)=>{
          const client=await access(server,name,args,ctx);
          const result=await client.callTool({name,arguments:args},undefined,{signal:ctx.signal,timeout:45000});
          return this.toolOutput(result);
        }),
    ];
  }

  toolOutput(result) {
    const text=result.content?.map(item=>item.type==='text' ? item.text : '['+item.type+']').join('\n') || JSON.stringify(result.structuredContent ?? {});
    if (result.isError) throw Error(text);
    return text;
  }

  async tools(signal) {
    const entries = await Promise.all(this.sources().filter(server => server.enabled).map(async server => {
      try {
        const connection = this.connection(server);
        const client = await connection;
        if (!client.getServerCapabilities()?.tools) return [];
        return (await this.listTools(server, signal)).map(tool => {
          const hash = createHash('sha256').update(server.id + ':' + tool.name).digest('hex').slice(0, 12);
          return {
            name: 'mcp_' + hash + '_' + tool.name.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 44),
            label: server.name + ' · ' + tool.name, description: (server.name + ': ' + (tool.description || tool.name)).slice(0, 1_000),
            parameters: tool.inputSchema,
            run: async (args, context) => {
              const accepted = await context.approve({ type: 'mcp', server: server.name, tool: tool.name, input: args });
              if (!accepted) throw new Error('用户拒绝 MCP 调用');
              if (!this.sources().some(entry => entry.id === server.id && entry.enabled)) throw new Error('MCP 服务已停用');
              if (this.connections.get(server.id) !== connection) throw new Error('MCP 连接已更新');
              const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { signal: context.signal, timeout: 45_000 });
              return this.toolOutput(result);
            },
          };
        });
      } catch {
        return [];
      }
    }));
    return [...this.discoveryTools(),...entries.flat().sort((a,b)=>a.name<b.name ? -1 : a.name>b.name ? 1 : 0).slice(0,70)];
  }

  close(id) {
    const pending = this.connections.get(id);
    this.connections.delete(id);
    if (pending) void pending.then(client => client.close()).catch(() => {});
  }

  stop() { for (const id of this.connections.keys()) this.close(id); }
}
