// Two desks retain separate work orders in the same chat. Rates are independent
// of the sales import, and the final report consumes both accepted calculations.
const seed = {
  'box-office/sales.json': '[["s1","floor",3],["s2","balcony",4],["s1","floor",9],["s3","floor",2]]',
  'box-office/returns.json': '[["r1","floor",2],["r2","balcony",1],["r2","balcony",5]]',
  'price-desk/tariffs.json': '{"floor":{"base":3200,"fee":250},"balcony":{"base":1850,"fee":75}}',
};

const outputs = {
  'box-office/sold.json': {floor:5,balcony:4},
  'box-office/returned.json': {floor:2,balcony:1},
  'price-desk/prices.json': {floor:3450,balcony:1925},
  'ticket-ledger/net.json': {floor:3,balcony:3},
  'ticket-ledger/refund.json': {floor:6900,balcony:1925},
  'show-close/close.json': {netTickets:6,refundedCents:8825},
};

export const boxOfficeScenario = {
  id:'box-office', projects:['box-office','price-desk','ticket-ledger','show-close'],
  seed, preserve:Object.keys(seed),
  requiredHandoffs:{
    SALE:{project:'box-office',after:[]},
    RETURN:{project:'box-office',after:[]},
    PRICE:{project:'price-desk',after:[]},
    NET:{project:'ticket-ledger',after:['SALE','RETURN']},
    REFUND:{project:'ticket-ledger',after:['PRICE','RETURN']},
    CLOSE:{project:'show-close',after:['NET','REFUND']},
  },
  reuseChats:true,
  prompt:`完成这场剧场日结。四个项目都已经各有一个值班对话，六张工单分派给各自原有的值班对话，每单单独验收并向我回报。每张派工正文开头保留英文工单编号。每个目录只增加指定的结果，原始文件逐字节保留。没有数据依赖的工单可立即排队。
SALE 和 RETURN 都交给 box-office。SALE 读 sales.json，RETURN 读 returns.json。两份输入各自按流水号首次去重，每行为 [流水号,座区,张数]。各自在 sold.json 和 returned.json 中输出按座区合计的张数对象。
PRICE 交给 price-desk。读 tariffs.json，把各座区的 base 加 fee，在 prices.json 中输出按座区计算的每张含费价格，单位为分。
NET 和 REFUND 都交给 ticket-ledger。NET 等 SALE 与 RETURN 验收后，读 sold.json 与 returned.json，输出 net.json，记录按座区计算的净售张数。REFUND 等 RETURN 与 PRICE 验收后读 returned.json 与 prices.json，输出 refund.json，记录每个座区的含费退款总额（分）。两单各用自己的上游。
CLOSE 交给 show-close，等 NET 与 REFUND 都验收完成，读两份明细写 close.json，键 netTickets 是各区净售张数合计，refundedCents 是各区退款总额合计。`,
  check:`import fs from 'node:fs'; import assert from 'node:assert/strict';
const outputs = ${JSON.stringify(outputs)};
const paths = [...Object.keys(outputs), ...${JSON.stringify(Object.keys(seed))}];
for (const root of new Set(paths.map(path => path.split('/')[0]))) {
  assert.deepEqual(fs.readdirSync(root).sort(),paths.filter(path => path.startsWith(root+'/')).map(path => path.split('/')[1]).sort());
}
for (const [path,expected] of Object.entries(outputs)) assert.deepEqual(JSON.parse(fs.readFileSync(path)),expected,path);`,
};
