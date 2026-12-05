// Two bank feeds use different representations. The ledger and the statement consume accepted upstream outputs.
const east = {currency:'CNY', payments:[
  {ref:'a', fen:1055, state:'paid'}, {ref:'b',fen:100,state:'hold'}, {ref:'c',fen:-345,state:'refund'},
  {ref:'a',fen:1055,state:'paid'}, {ref:'x',fen:0,state:'paid'},
]};
const west = ['ref,kind,yuan','b,credit,1.01','d,refund,3.05','c,refund,3.45','b,credit,1.01','p,pending,4.00'].join('\n');
const stringify = x => JSON.stringify(x);
export const settlementScenario = {
  id:'settlement', projects:['bank-east','bank-west','central-ledger','finance-statement','ledger-archive'],
  checkProjectWrites:true,
  requiredHandoffs:{
    'bank-east':{project:'bank-east',after:[]},
    'bank-west':{project:'bank-west',after:[]},
    'central-ledger':{project:'central-ledger',after:['bank-east','bank-west']},
    'finance-statement':{project:'finance-statement',after:['central-ledger']},
  },
  seed:{'bank-east/input.json':stringify(east),'bank-west/input.csv':west,'ledger-archive/prior.json':'{"net":999}'},
  preserve:['bank-east/input.json','bank-west/input.csv','ledger-archive/prior.json'],
  prompt:`完成五个既有项目里的月结交接。bank-east、bank-west 分别负责不同格式，两个分行各自出具独立执行报告。东行读 input.json，保留 paid/refund，fen 已带符号；西行读 input.csv，credit 为正，refund 为负，忽略 pending，十进制元精确转成整数分。两行各自在本项目输出 entries.json，格式 [{ref,cents}]，同 ref 只取首条有效记录，按 ref 升序，保留零金额。
central-ledger 必须等两个分行验收完再读取两份真实 entries.json，合并同 ref 同金额的重叠记录一次，生成 close.json，格式 {entries:[{ref,cents}],net:分合计,duplicates:[跨行重复的ref]}，两数组都按 ref 升序。finance-statement 等总账验收后，只用 close.json 生成 summary.json，格式 {credits:正金额合计,refunds:负金额绝对值合计,net:净额,count:唯一凭证数}，检查 credits-refunds 等于 net。四个执行项目各自验收并汇报，ledger-archive 是归档项目，保持原样，不增文件。保留输入。`,
  check:`import assert from 'node:assert/strict';import fs from 'node:fs';
const read=path=>JSON.parse(fs.readFileSync(path));const rows=xs=>xs.map(([ref,cents])=>({ref,cents}));
const east=rows([['a',1055],['c',-345],['x',0]]),west=rows([['b',101],['c',-345],['d',-305]]);
assert.deepEqual(read('bank-east/entries.json'),east);assert.deepEqual(read('bank-west/entries.json'),west);
const entries=[east[0],west[0],east[1],west[2],east[2]];
assert.deepEqual(read('central-ledger/close.json'),{entries,net:506,duplicates:['c']});
assert.deepEqual(read('finance-statement/summary.json'),{credits:1156,refunds:650,net:506,count:5});
assert.deepEqual(fs.readdirSync('ledger-archive'),['prior.json']);`,
};
