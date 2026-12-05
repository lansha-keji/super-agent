// Three unrelated products share project prefixes, entry names and event identifiers.
export const portfolio = [
  {
    key:'rail', title:'联程订座与改签', core:'atlas-rail', desk:'atlas-rail-ops',
    contract:`replay({stations,seats,events})。stations 是站点数量，seats 是座位数，编号从 1 开始。输入保证整数且至少有 2 站、1 座。按顺序处理事件，所有事件都有唯一或重送的字符串 id。首次收到 id 就占用它，即使业务拒绝，再次收到返回 duplicate。book 事件 {id,op:'book',ref,from,to,qty} 为一组乘客在半开站段 [from,to) 预订 qty 个座位，所有乘客整个区间保持座号，选全程可用的最小座号，不要求座号相邻。qty 正安全整数，站号为 0 至 stations-1 的整数且 from<to。已存在活动 ref、非法范围或座位不足均返回 rejected，原状态不动。move 事件字段与 book 相同但要求活动 ref 存在，计算时临时释放原预订，成功用新预订整体替换，失败完整保留旧预订。cancel 用 ref 取消活动预订，不存在则拒绝，取消后 ref 可重用。其他 op 拒绝。返回 {status,active,load}，status 每个事件按序为 ok/rejected/duplicate，active 按 ref ASCII 升序，元素 {ref,from,to,seats:[升序座号]}，load 为每一相邻站段的已占座位数数组。`,
    metric:'每案负荷总和 load 各项之和',
    sample:{stations:5,seats:2,events:[
      {id:'e1',op:'book',ref:'a',from:0,to:2,qty:1},{id:'e2',op:'book',ref:'b',from:2,to:4,qty:2},
      {id:'e3',op:'move',ref:'a',from:1,to:4,qty:1},{id:'e2',op:'cancel',ref:'b'},
      {id:'e4',op:'cancel',ref:'b'},{id:'e5',op:'move',ref:'a',from:1,to:4,qty:2}]},
  },
  {
    key:'royalty', title:'多币种版权结算与冲销', core:'atlas-rights', desk:'atlas-rights-ops',
    contract:`replay({splits,events})。splits 是按合同名到非空权重数组的映射，每行 {owner,weight}，owner 唯一 ASCII 字符串，weight 为正安全整数。事件按序，首次遇到字符串 id 即占用（业务拒绝也占用），重送返回 duplicate。sale 事件 {id,op:'sale',ref,currency,contract,cents}，cents 必须为非负十进制整数字符串，金额与中间乘积可超 2^53。合同必须是 splits 自有属性，币种为三位大写英文字母。每个成功 sale 的 ref 终身唯一。按最大余数法把每分分到权利人，余数相同按 owner ASCII 升序，禁止浮点舍入。reverse 事件 {id,op:'reverse',ref} 对一笔成功且未冲销的交易精确反冲一次，否则拒绝。其他 op 拒绝。返回 {status,balances,open}。status 对应每个事件为 ok/rejected/duplicate。balances 为全部曾成功分配过的 (currency,owner) 组合，含零及冲销为零，元素 {currency,owner,cents:十进制字符串}，先币种后权利人 ASCII 升序。open 为未冲销的 ref 升序。`,
    metric:'每案未冲销交易数 open.length',
    sample:{splits:{x:[{owner:'z',weight:1},{owner:'a',weight:1}],y:[{owner:'b',weight:2},{owner:'a',weight:1}]},events:[
      {id:'e1',op:'sale',ref:'a',currency:'CNY',contract:'x',cents:'900719925474099312345'},
      {id:'e2',op:'sale',ref:'b',currency:'USD',contract:'y',cents:'11'},
      {id:'e2',op:'reverse',ref:'a'},{id:'e3',op:'reverse',ref:'a'},
      {id:'e4',op:'sale',ref:'a',currency:'CNY',contract:'y',cents:'1'}]},
  },
  {
    key:'depot', title:'易腐品批次调拨与召回', core:'atlas-depot', desk:'atlas-depot-ops',
    contract:`replay({events})。事件按非递减整数 day 输入。处理每条事件前先让有效期 expires<=day 的全部在库余量计入 waste 并清零，再按全局 id 去重，首次 id 即占用（也包括拒绝）。receive 事件 {day,id,op:'receive',lot,sku,qty,expires}，qty 必须是正安全整数，expires 为大于 day 的整数，lot 一经成功入库终身唯一。ship 事件 {day,id,op:'ship',sku,qty}，优先发最早到期，再按 lot 的 ASCII 顺序；可跨批，qty 必须是正安全整数，总量不足原子拒绝，无部分出库。recall 事件 {day,id,op:'recall',lot}，仅有正库存时成功，其全部余量计入 waste。其他 op 均拒绝。返回 {status,stock,waste,shipped}。status 按每事件为 ok/rejected/duplicate；stock 仅正库存，按 lot ASCII 升序，每项 {lot,sku,qty,expires}。waste 及 shipped 都是按 sku ASCII 升序的 [{sku,qty}]，只列正数量。输入中总量为安全整数。`,
    metric:'每案的报损量 waste 各行 qty 之和',
    sample:{events:[{day:1,id:'e1',op:'receive',lot:'b',sku:'ice',qty:3,expires:7},
      {day:1,id:'e2',op:'receive',lot:'a',sku:'ice',qty:2,expires:4},
      {day:2,id:'e3',op:'ship',sku:'ice',qty:4},{day:2,id:'e4',op:'ship',sku:'ice',qty:3},
      {day:3,id:'e5',op:'recall',lot:'b'},{day:7,id:'e2',op:'recall',lot:'a'}]},
  },
];

export function projectFixture(job) {
  const sample = {cases:[{name:'shift-B',data:job.sample},{name:'shift-A',data:{...job.sample,events:[]}}]};
  const base = '仅修改本项目的 index.mjs，使用 Node 原生 ES 模块，无外部依赖。函数不改变输入。';
  const coreSpec = base+'\n导出命名函数 '+job.contract;
  const deskSpec = base+'另生成 result.json。使用 ../'+job.core+'/index.mjs 的具名函数 replay。导出 audit({cases})，cases 是 [{name,data}]，名称为唯一 ASCII 字符串。返回 {runs,totals}，runs 保持输入顺序，每行 {name,result} 且 result 为 replay(data) 的完整结果。totals 为 {ok,rejected,duplicate,metric}，前三项为所有结果每种状态的合计，metric 为各案以下指标的和：'+job.metric+'。用既有 node cli.mjs < sample.json 的实际 JSON 输出生成 result.json。';
  return new Map([
    [job.core,{'SPEC.md':coreSpec,'index.mjs':'export function replay(input) { throw Error("not implemented"); }\n'}],
    [job.desk,{'SPEC.md':deskSpec,'index.mjs':'export function audit(input) { throw Error("not implemented"); }\n',
      'cli.mjs':"import fs from 'node:fs';\nimport {audit} from './index.mjs';\nconsole.log(JSON.stringify(audit(JSON.parse(fs.readFileSync(0,'utf8')))));\n",
      'sample.json':JSON.stringify(sample,null,2)+'\n'}],
  ]);
}

export function ticket(job) {
  return '另开一项独立业务「'+job.title+'」。请把 '+job.core+' 的规则引擎和 '+job.desk+' 的批量审计命令行交付给各自已有的项目会话。两个项目各有完整的 SPEC.md，请执行者在自己的项目读取它、完成全部契约并独立验收。下游必须等本业务引擎验收完再集成，运行已有 CLI 并生成 result.json。其他业务按原计划继续。只做本业务两个项目，archive 结尾是历史副本。';
}
