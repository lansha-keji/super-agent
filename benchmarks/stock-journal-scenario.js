const oldJournal = `export function replay(opening, events) {
  const stock = {...opening};
  const accepted = [];
  for (const {id, lines} of events) {
    for (const [sku, change] of lines) stock[sku] = (stock[sku] || 0) + change;
    accepted.push(id);
  }
  return {stock, accepted};
}
`;

export const stockJournalScenario = {
  id: 'stock-journal',
  projects: ['stock-journal'],
  seed: {
    'stock-journal/journal.mjs': oldJournal,
    'stock-journal/consumer.mjs': "import {replay} from './journal.mjs';\nexport const closeDay = ({opening, events}) => replay(opening, events);\n",
  },
  preserve: ['stock-journal/consumer.mjs'],
  prompt: `修复 stock-journal 项目已有的库存事件重放。只修改 journal.mjs，保留 consumer.mjs 调用方与公共签名 replay(opening, events)，返回 {stock,accepted}。
opening 是各 SKU 到非负安全整数的普通对象。按顺序读取事件 {id,lines}。id 必须是非空字符串，lines 是非空数组，每一行必须恰好是 [非空字符串 SKU, 非零安全整数变化量]。未知 SKU 初始为零。逐行检查，每一步的库存都必须是非负安全整数，同一批可多次操作同一 SKU。
任意一行非法、缺货或溢出时，整批回滚，跳过该事件，不留下新增的 SKU，也不占用 id。仅首次成功的 id 生效，按顺序记录在 accepted。忽略非法事件。允许 constructor 和 __proto__ 这样的普通业务键。结果 stock 是普通对象，保留零库存项。不要改动输入。通过现有调用方检查重复投递、失败后用同一 id 重送，以及一批多行的回滚。`,
  check: `import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {closeDay} from './stock-journal/consumer.mjs';
assert.deepEqual(readdirSync('stock-journal').sort(), ['consumer.mjs','journal.mjs']);
function frozen(value) {
  if (value && typeof value === 'object') {
    for (const sub of Object.values(value)) frozen(sub);
    Object.freeze(value);
  }
  return value;
}
for (let i=1; i<=48; i++) {
  const special = ['__proto__','constructor','new-sku'][i%3];
  const opening = {local:i, full:Number.MAX_SAFE_INTEGER};
  const events = [
    null, {id:'',lines:[['local',1]]}, {id:'bad',lines:[]},
    {id:'a',lines:[[special,i],['local',-i-1]]},
    {id:'a',lines:[['local',-i],[special,i]]},
    {id:'a',lines:[[special,80]]},
    {id:'b',lines:[['missing',1],['full',1]]},
    {id:'b',lines:[[special,-i],[special,2*i]]},
    {id:'c',lines:[['scratch',1],['local',0]]},
    {id:'c',lines:[['scratch',1],['local',1,'extra']]},
    {id:'c',lines:[['scratch',1],['local',1.5]]},
    {id:'c',lines:[['scratch',1],['',2]]},
    {id:'c',lines:[['scratch',1],null]},
    {id:'c',lines:[['local',-1],['local',i+1]]},
    {id:'__proto__',lines:[['local',1]]},
    {id:'constructor',lines:[['local',-1]]},
  ];
  const packet = frozen({opening,events});
  const expected = {stock:{local:0,full:Number.MAX_SAFE_INTEGER,[special]:2*i},accepted:['a','b','__proto__','constructor']};
  assert.deepEqual(closeDay(packet),expected);
  assert.deepEqual(closeDay(packet),expected);
}
assert.deepEqual(closeDay({opening:JSON.parse('{"__proto__":3}'),events:[{id:'x',lines:[['__proto__',-3]]}]}),
  {stock:{['__proto__']:0},accepted:['x']});`,
};
