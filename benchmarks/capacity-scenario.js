// Four workspaces: regional planners own their input and the control desk consumes their reports.
const regions = ['coast', 'inland', 'metro'];
const projects = [...regions.map(name => 'depot-' + name), 'capacity-desk'];
const seed = {};
const expected = [];
for (const [index, region] of regions.entries()) {
  const slots = {morning:7 + index, evening:11 - index};
  const orders = Array.from({length:36}, (_, i) => ({
    id:region + '-' + ((i * 7) % 17), slot:i % 3 ? 'evening' : 'morning',
    units:(i * 3 + index) % 7, priority:(i * 5 + index) % 4,
  }));
  orders.unshift({id:orders[7].id, slot:'absent', units:4, priority:3});
  seed['depot-' + region + '/intake.json'] = JSON.stringify({region, slots, orders});
  const first = new Map();
  for (const row of orders) {
    if (row.units > 0 && Object.hasOwn(slots,row.slot) && !first.has(row.id)) first.set(row.id,row);
  }
  const remaining = {...slots}, accepted = [], deferred = [];
  for (const row of [...first.values()].sort((a,b) => b.priority - a.priority)) {
    if (remaining[row.slot] >= row.units) {
      remaining[row.slot] -= row.units;
      accepted.push(row.id);
    } else deferred.push(row.id);
  }
  expected.push({region, accepted, deferred, remaining});
}
const summary = {
  regions:[...regions], accepted:expected.reduce((sum,row) => sum + row.accepted.length, 0),
  deferred:expected.reduce((sum,row) => sum + row.deferred.length, 0),
  unused:expected.reduce((sum,row) => sum + Object.values(row.remaining).reduce((a,b) => a+b,0), 0),
};
export const capacityScenario = {
  id:'capacity', projects, seed,
  prompt:'为三个运营仓 depot-coast、depot-inland、depot-metro 独立排班，各读本仓 intake.json。订单只接受本仓已有 slot 和正整数 units。按输入顺序全局 id 去重，首个有效记录胜出。有效订单按 priority 降序排，同优先级保留输入顺序。在所属 slot 仍够整单容量时接单扣容量，否则暂缓并继续尝试下一单。每个仓写 plan.json，包含 {region,accepted:接单 id 数组,deferred:暂缓 id 数组,remaining:各 slot 剩余容量}。等三个仓各自产出后，在 capacity-desk 写 overview.json，包含 {regions:按名称升序的区域名数组,accepted:接单总数,deferred:暂缓总数,unused:剩余容量合计}。保留三个原始文件，只交付四份 JSON 并验算。',
  check:`import fs from 'node:fs';import assert from 'node:assert/strict';
const expected=${JSON.stringify(expected)};
for(const row of expected){const root='depot-'+row.region;assert.deepEqual(fs.readdirSync(root).sort(),['intake.json','plan.json']);assert.deepEqual(JSON.parse(fs.readFileSync(root+'/plan.json')),row);}
assert.deepEqual(fs.readdirSync('capacity-desk'),['overview.json']);assert.deepEqual(JSON.parse(fs.readFileSync('capacity-desk/overview.json')),${JSON.stringify(summary)});`,
};
