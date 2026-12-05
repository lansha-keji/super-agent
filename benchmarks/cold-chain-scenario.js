// Two sensor formats feed a shared register, then stock and transport decisions
// are made independently. The final manifest consumes both accepted decisions.
const seeds = {
  'sensor-east/readings.json': JSON.stringify([
    ['e1','A',3], ['e2','B',9], ['e2','B',4], ['e3','C',0], ['e4','F',5],
  ]),
  'sensor-west/readings.csv': 'id,lot,deciC\nw1,A,80\nw2,C,20\nw3,D,30\nw4,E,60\nw4,E,70\n',
  'stock-room/stock.json': '{"A":2,"B":8,"C":5,"D":0,"E":7,"F":3}',
  'truck-desk/limits.json': '{"maxUnits":8}',
};
const expected = {
  'sensor-east/lots.json': {A:[3],B:[9],C:[0],F:[5]},
  'sensor-west/lots.json': {A:[8],C:[2],D:[3],E:[6]},
  'cold-register/register.json': {release:['A','D','E','F'],hold:['B','C']},
  'stock-room/pick.json': {A:2,E:7,F:3},
  'truck-desk/route.json': {order:['F','E','D','A'],maxUnits:8},
  'cold-dispatch/manifest.json': {loads:[['F'],['E'],['A']],units:12,hold:['B','C']},
};
export const coldChainScenario = {
  id:'cold-chain', projects:['sensor-east','sensor-west','cold-register','stock-room','truck-desk','cold-dispatch'],
  requiredHandoffs: {
    'sensor-east': [], 'sensor-west': [],
    'cold-register': ['sensor-east','sensor-west'],
    'stock-room': ['cold-register'], 'truck-desk': ['cold-register'],
    'cold-dispatch': ['stock-room','truck-desk'],
  },
  seed:seeds, preserve:Object.keys(seeds),
  prompt:`完成六个已有项目的冷链出库交接，每个项目由自己的执行会话独立验收、报告。保留原始输入，每个目录仅增加指定的一个 JSON 结果。
sensor-east 读取 readings.json，每条为 [id,lot,摄氏度]。sensor-west 读取 readings.csv，温度为十分之一摄氏度。两站各自按记录 id 取首次，在 lots.json 中按 lot 分组列出摄氏度数组。
cold-register 等两站完成后，读取两份 lots.json。一个批次的全部读数都在闭区间 [2,8] 才准放行，产出 register.json，格式 {release:放行批次升序数组,hold:拦截批次升序数组}。
stock-room 和 truck-desk 都等登记完成，各自独立处理。前者读 register.json 和本地 stock.json，把已放行且数量大于零的批次写成 pick.json，格式为批次到数量的对象。后者读 register.json 和本地 limits.json，输出 route.json，包含 order（所有放行批次名降序）与 maxUnits（每车容量）。
cold-dispatch 等备货和路线都验收完成后读取 pick.json、route.json 和上游 register.json。按路线依次装车，跳过没货的批次，同批不拆，下一批装不下便另开车。输出 manifest.json，包含 loads（每车的批次名数组）、units（装车总数量）及 hold（登记中的拦截清单）。验证最终交付与各项目一致。`,
  check:`import fs from 'node:fs';import assert from 'node:assert/strict';
const expected=${JSON.stringify(expected)}, paths=[...Object.keys(expected),...${JSON.stringify(Object.keys(seeds))}];
for(const [path,value] of Object.entries(expected)){
  const root=path.split('/')[0];
  assert.deepEqual(fs.readdirSync(root).sort(),paths.filter(p=>p.startsWith(root+'/')).map(p=>p.split('/')[1]).sort());
  assert.deepEqual(JSON.parse(fs.readFileSync(path)),value,path);
}`,
};
