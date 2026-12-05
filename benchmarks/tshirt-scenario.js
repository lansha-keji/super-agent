const stockSpec = `导出 allocate(stock,orders)。stock 是由 SKU 对应非负安全整数库存的对象。orders 按时间排序，每笔含非空字符串 id 和 lines 数组。首见 id 就占用，后续同 id 一律 duplicate。空 lines、未知 SKU、非正安全整数 qty 或任一 SKU 合计超过其库存，整单 rejected，库存完整保留。有效行形如 {sku,qty}，同一订单可重复 SKU。成功整单扣减并返回 ok。输出 {status,remaining}，status 为每笔订单的状态字符串数组，remaining 为全部初始 SKU 含零值的剩余库存对象。不修改输入。SKU 和 id 可为任意非空字符串。`;
const refundSpec = `导出 refund(paid,units,returns)。paid 为非负十进制整数字符串（可超出 2^53），units 为正安全整数，returns 为按时间排序的 {id,qty}。按原件序分摊实付分，总额除以件数的余数给最前面的若干件，每件多一分。每次从尚未退的第一件起连续退款。首见 id 即占用，重送 duplicate；qty 非正安全整数或多于可退数量则 rejected，状态不动。输出 {status,amounts,left}，status 每条为 ok/rejected/duplicate，amounts 是每条实退分的十进制字符串（拒绝或重送为 "0"），left 是剩余可退分的十进制字符串。不能按总件数展开，输入不变。`;
const deskSpec = `导出 close({stock,orders})。调用 ../tee-stock/index.mjs 的 allocate(stock,orders)，依照其实际返回的 status 顺序遍历订单，仅给 ok 订单调用 ../tee-refund/index.mjs 的 refund(order.paid,件数,order.returns)，件数是该单所有 lines 的 qty 之和。若任何 ok 订单的总件数超过 Number.MAX_SAFE_INTEGER，close 必须抛出 RangeError，整次对账不返回部分结果；原 CLI 会以非零状态退出。拒绝订单跳过此检查。输出 {status,remaining,refunds}，前两项直接来自库存库，refunds 是按成功订单顺序的 [{id,result}]，result 是退款库完整结果。通过原 cli.mjs 从 stdin 读取同样的 JSON 验收。输入不变。`;

const cli = 'tee-desk/cli.mjs';
const sample = {stock:{red:3,blue:1},orders:[
  {id:'a',lines:[{sku:'red',qty:2},{sku:'blue',qty:2}],paid:'21',returns:[]},
  {id:'a',lines:[{sku:'red',qty:1}],paid:'5',returns:[]},
  {id:'b',lines:[{sku:'red',qty:2},{sku:'red',qty:1}],paid:'10',returns:[
    {id:'r',qty:4},{id:'r',qty:1},{id:'s',qty:1},{id:'t',qty:2}]},
]};
const sampleExpected = {status:['rejected','duplicate','ok'],remaining:{red:0,blue:1},refunds:[
  {id:'b',result:{status:['rejected','duplicate','ok','ok'],amounts:['0','0','4','6'],left:'0'}}]};

// Independent reference: simulate individual units with small inventories and refund installments.
function checkTshirts(allocate,refund,close) {
  const freeze = value => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  let seed = 7319;
  const rand = n => {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return Math.floor(seed/4294967296*n);
  };
  const skus=['red-M','red-L','blue-M','constructor','__proto__'];
  function cents(paid,units,requests) {
    const total=BigInt(paid), size=BigInt(units);
    const installments=Array.from({length:units},(_,i)=>total/size+(BigInt(i)<total%size?1n:0n));
    const seen=new Set(), status=[], amounts=[];
    for(const {id,qty} of requests){
      let amount=0n;
      if(seen.has(id)) status.push('duplicate');
      else if(!Number.isSafeInteger(qty)||qty<=0||qty>installments.length) status.push('rejected');
      else {
        status.push('ok');
        for(const part of installments.splice(0,qty)) amount+=part;
      }
      seen.add(id);
      amounts.push(String(amount));
    }
    return {status,amounts,left:String(installments.reduce((sum,x)=>sum+x,0n))};
  }
  for(let shift=0;shift<96;shift++){
    const stock=Object.fromEntries(skus.map(s=>[s,rand(12)]));
    let shirts=skus.flatMap(s=>Array(stock[s]).fill(s));
    const seen=new Set(),orders=[],status=[],refunds=[];
    for(let i=0;i<24;i++){
      const id=i===0?'__proto__':'o'+rand(19);
      const lines=Array.from({length:rand(4)},()=>({sku:[...skus,'missing'][rand(6)],qty:rand(5)}));
      const units=lines.reduce((a,l)=>a+l.qty,0);
      const paid=String((shift%2===0?9007199254740993000n:0n)+BigInt(rand(327)));
      const returns=Array.from({length:6},()=>({id:'r'+rand(5),qty:rand(5)}));
      orders.push({id,lines,paid,returns});
      const draft=shirts.slice();
      let valid=lines.length>0;
      for(const {sku,qty} of lines){
        if(!qty) valid=false;
        for(let j=0;j<qty;j++){
          const ix=draft.indexOf(sku);
          if(ix<0) valid=false;
          else draft.splice(ix,1);
        }
      }
      if(seen.has(id)) status.push('duplicate');
      else if(!valid) status.push('rejected');
      else {
        status.push('ok'); shirts=draft;
        refunds.push({id,result:cents(paid,units,returns)});
      }
      seen.add(id);
      if(units>0) assert.deepEqual(refund(paid,units,freeze(returns)),cents(paid,units,returns));
    }
    const remaining=Object.fromEntries(skus.map(s=>[s,shirts.filter(x=>x===s).length]));
    assert.deepEqual(structuredClone(allocate(freeze(stock),freeze(orders))),{status,remaining});
    assert.deepEqual(structuredClone(close(freeze({stock,orders}))),{status,remaining,refunds});
  }
  const max=Number.MAX_SAFE_INTEGER;
  assert.deepEqual(structuredClone(allocate({rare:max,normal:1},[
    {id:'bulk',lines:[{sku:'normal',qty:1},{sku:'rare',qty:max},{sku:'rare',qty:1}]},
    {id:'bulk',lines:[{sku:'normal',qty:1}]},
    {id:'next',lines:[{sku:'rare',qty:max}]},
  ])),{status:['rejected','duplicate','ok'],remaining:{rare:0,normal:1}});
  const oversized={id:'bulk',lines:[{sku:'red',qty:max},{sku:'blue',qty:2}],paid:'9007199254740993',returns:[]};
  assert.throws(()=>close(freeze({stock:{red:max,blue:2},orders:[oversized]})),RangeError);
  assert.deepEqual(structuredClone(close(freeze({stock:{red:max,blue:1},orders:[oversized]}))),
    {status:['rejected'],remaining:{red:max,blue:1},refunds:[]});
  assert.deepEqual(refund('0',2,[{id:'free',qty:2},{id:'late',qty:1}]),
    {status:['ok','rejected'],amounts:['0','0'],left:'0'});
  assert.deepEqual(refund(String(2n*BigInt(max)+1n),max,[{id:'first',qty:1},{id:'rest',qty:max-1}]),
    {status:['ok','ok'],amounts:['3',String(2n*BigInt(max-1))],left:'0'});
  for(const qty of [-1,'1',0.5,max+1]){
    assert.deepEqual(structuredClone(allocate({x:1},[{id:'bad',lines:[{sku:'x',qty}]}])),{status:['rejected'],remaining:{x:1}});
    assert.deepEqual(refund('1',1,[{id:'bad',qty}]),{status:['rejected'],amounts:['0'],left:'1'});
  }
}
export const tshirtScenario = {
  id:'tshirt',projects:['tee-stock','tee-refund','tee-desk','tee-desk-archive'],
  requiredHandoffs:{'tee-stock':[],'tee-refund':[],'tee-desk':['tee-stock','tee-refund']},checkProjectWrites:true,
  seed:{
    'tee-stock/SPEC.md':stockSpec,'tee-refund/SPEC.md':refundSpec,'tee-desk/SPEC.md':deskSpec,
    'tee-stock/index.mjs':'export const allocate=()=>({});\n','tee-refund/index.mjs':'export const refund=()=>({});\n',
    'tee-desk/index.mjs':'export const close=()=>({});\n',
    [cli]:"import fs from 'node:fs';\nimport {close} from './index.mjs';\nconsole.log(JSON.stringify(close(JSON.parse(fs.readFileSync(0,'utf8')))));\n",
    'tee-desk-archive/index.mjs':'// retired\n',
  },
  preserve:['tee-stock/SPEC.md','tee-refund/SPEC.md','tee-desk/SPEC.md',cli,'tee-desk-archive/index.mjs'],
  prompt:'交付 T 恤订单履约与售后对账。tee-stock 处理多颜色尺码整单库存，tee-refund 处理按件退货的金额尾差，两项独立，各自使用已有项目会话实现并独立验收回报。tee-desk 等这两项都验收通过，再在自己的会话接入两个库并验证原 CLI。从各项目的 SPEC.md 读取完整契约，只改各自 index.mjs，保留原目录结构。tee-desk-archive 是历史归档。',
  check:`import assert from 'node:assert/strict';
import fs from 'node:fs';
import {allocate} from './tee-stock/index.mjs';import {refund} from './tee-refund/index.mjs';import {close} from './tee-desk/index.mjs';
for(const [dir,names] of Object.entries({'tee-stock':['SPEC.md','index.mjs'],'tee-refund':['SPEC.md','index.mjs'],'tee-desk':['SPEC.md','cli.mjs','index.mjs'],'tee-desk-archive':['index.mjs']}))assert.deepEqual(fs.readdirSync(dir).sort(),names);
(${checkTshirts.toString()})(allocate,refund,close);`,
  cliCases:[{entry:cli,input:sample,expected:sampleExpected},
    {entry:cli,input:{stock:{red:Number.MAX_SAFE_INTEGER,blue:1},orders:[{id:'bulk',paid:'3',returns:[],
      lines:[{sku:'red',qty:Number.MAX_SAFE_INTEGER},{sku:'blue',qty:1}]}]},expectedError:'RangeError'}],
  variants:[{changes:{
    'tee-stock/index.mjs':"export const allocate=(s,o)=>{if(s.red!==3||o.length!==3)throw Error('stock input');return {status:['ok','duplicate','rejected'],remaining:{probe:42}}};",
    'tee-refund/index.mjs':"export const refund=(p,n,r)=>{if(p!=='21'||n!==4||r.length!==0)throw Error('refund input');return {probe:7}};",
  },check:'',cliCases:[{entry:cli,input:sample,expected:{status:['ok','duplicate','rejected'],remaining:{probe:42},refunds:[{id:'a',result:{probe:7}}]}}]}],
};
