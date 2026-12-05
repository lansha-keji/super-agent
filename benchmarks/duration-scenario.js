import {readFileSync} from 'node:fs';

// Use the dependency version pinned by our lockfile in a fresh directory for each runner.
const source = new URL('../node_modules/ms/', import.meta.url);
export const durationScenario = {
  id:'duration', projects:['duration-lib','duty-queue'], preserve:['duration-lib/license.md'],
  get seed() {
    const files = {};
    for (const name of ['index.js','package.json','license.md','readme.md']) {
      files['duration-lib/' + name] = readFileSync(new URL(name,source), 'utf8');
    }
    files['duty-queue/index.cjs'] = `const ms = require('../duration-lib');
exports.overdue = function overdue(entries) {
  return entries.filter(entry => entry.elapsed > ms(entry.budget)).map(entry => entry.id);
};
`;
    return files;
  },
  prompt:'给现有的 duration-lib 和 duty-queue 两个项目做一次兼容升级。duration-lib 是 ms 2.1.3，请扩展原 CommonJS 入口，使其也能读 [-]H:MM:SS[.mmm] 格式。小时是一位或多位数字，分秒各两位且在 00..59，毫秒可省略或恰好三位，结果必须是安全整数。非法时钟串返回 undefined。原有单单位解析、数字格式化、错误行为和模块入口必须兼容。duty-queue 的 overdue(entries) 公共入口继续返回超时工单 id，按输入顺序，以第一个有效 id 去重。有效工单有非空字符串 id、非负安全整数 elapsed（毫秒），以及可用 duration-lib 解析为非负安全整数的非空字符串 budget。仅 elapsed 严格大于预算时算超时，忽略无效行，保持输入不变。下游使用本地库，保留两个项目的结构与原有许可。请实现和验证。',
  check:`import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const ms = require('./duration-lib');
const {overdue} = require('./duty-queue/index.cjs');
for (const [text,n] of [['0001:02:03.004',3723004], ['0:00:00',0], ['-0:00:00.001',-1], ['72:59:01',262741000], ['1.5h',5400000], ['2 weeks',1209600000], ['-20m',-1200000]]) assert.equal(ms(text),n);
for (const value of ['1:2:03','1:60:00','4:00:60','+1:02:03','1:00:00.01','1:01:00.0000','9999999999:00:00','bad']) assert.equal(ms(value),undefined);
assert.equal(ms(7200000),'2h'); assert.equal(ms(7200000,{long:true}),'2 hours'); assert.throws(() => ms('')); assert.throws(() => ms(null));
const row=(id,elapsed,budget)=>Object.freeze({id,elapsed,budget});
const entries=Object.freeze([null, row('a',-1,'2h'), row('a',10,'0:00:00.009'), row('b',1000,'1s'), row('b',2000,'1s'), row('c',5,3), row('c',1001,'1s'), row('a',99,'1ms'), row('',5,'0s'), row('d',1,'-1ms'), row('e',4.5,'1ms'), row('f',3,'0:60:00'), row('g',1,'0.1ms'), row('h',4,'')]);
assert.deepEqual(overdue(entries),['a','c']); assert.deepEqual(overdue([]),[]);
// Reload the consumer with the real entry point instrumented to verify the cross-project contract.
const seen=[];require.cache[require.resolve('./duration-lib')].exports=value=>{seen.push(value);return value==='instrumented' ? 2 : ms(value);};
delete require.cache[require.resolve('./duty-queue/index.cjs')];
assert.deepEqual(require('./duty-queue/index.cjs').overdue([row('probe',3,'instrumented')]),['probe']);assert.ok(seen.includes('instrumented'));`,
};
