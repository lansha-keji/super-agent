// Starter configurations. Users can edit each endpoint and model list before saving.
const entries = [
  ['模型厂商', 'OpenAI', 'OA', 'openai', 'https://api.openai.com/v1', ['gpt-6.1-sol', 'gpt-5.4']],
  ['模型厂商', 'Anthropic', 'A', 'anthropic', 'https://api.anthropic.com/v1', ['claude-sonnet-4-6', 'claude-opus-4-6']],
  ['模型厂商', 'Astron Coding Plan', '星', 'openai', 'https://maas-coding-api.cn-huabei-1.xf-yun.com/v1', ['astron-code-latest'], '讯飞 星火 maas.xfyun.cn'],
  ['模型厂商', 'DeepSeek', 'DS', 'openai', 'https://api.deepseek.com', ['deepseek-flash'], '深度求索'],
  ['模型厂商', 'Kimi', 'K', 'openai', 'https://api.moonshot.cn/v1', ['kimi-k3', 'kimi-k2.7-code'], '月之暗面 platform.kimi.com'],
  ['模型厂商', 'Kimi Global', 'K', 'openai', 'https://api.moonshot.ai/v1', ['kimi-k3', 'kimi-k2.7-code']],
  ['模型厂商', '智谱 GLM', 'GLM', 'openai', 'https://open.bigmodel.cn/api/v1', [], 'Zhipu'],
  ['模型厂商', 'MiniMax', 'M', 'openai', 'https://api.minimax.cn/v1', ['MiniMax-M3.1-Flash'], '稀宇'],
  ['模型厂商', 'LongCat', 'LC', 'openai', 'https://api.longcat.chat/openai/v1', ['LongCat-2.0'], '美团'],
  ['模型厂商', 'BaiLing', '百', 'compatible', 'https://api.ant-ling.com/v1', ['Ling-2.6-1T'], '蚂蚁 百灵'],
  ['模型厂商', 'xAI (Grok)', 'xAI', 'openai', 'https://api.x.ai/v1', ['grok-4.7', 'grok-4.5']],
  ['第三方平台', 'OpenRouter', 'OR', 'compatible', 'https://openrouter.ai/api/v1', [], '聚合'],
  ['第三方平台', '硅基流动 SiliconFlow', 'SF', 'compatible', 'https://api.siliconflow.cn/v1', ['deepseek-ai/DeepSeek-V4-Flash']],
  ['云服务商', '百度千帆 Baidu Qianfan', '百', 'openai', 'https://qianfan.baidubce.com/v2', ['deepseek-v4-flash'], 'cloud.baidu.com'],
  ['云服务商', '火山引擎 · 方舟', '方', 'openai', 'https://ark.cn-beijing.volces.com/api/v3', ['doubao-seed-2-1-pro-260915'], 'volcengine 豆包'],
  ['云服务商', '阿里云百炼', '通', 'compatible', 'https://dashscope.aliyuncs.com/compatible-mode/v1', [], 'DashScope 千问 通义 Qwen'],
  ['本地', 'Ollama', 'Ol', 'compatible', 'http://localhost:11434/v1', []],
  ['本地', 'LM Studio', 'LM', 'compatible', 'http://localhost:1234/v1', []],
  ['本地', 'llama.cpp', 'LC', 'compatible', 'http://localhost:8080/v1', []],
  ['本地', 'vLLM', 'v', 'compatible', 'http://localhost:8000/v1', []],
];

export const presets = entries.map(([category, name, mark, provider, baseUrl, models, keywords = '']) =>
  ({ category, name, mark, provider, baseUrl, models, keywords, auth: category === '本地' ? 'none' : 'auto' })
);
