import test from 'node:test';
import assert from 'node:assert/strict';
import {executionReceipts,reviewExecutionReceipts} from '../src/execution-receipts.js';
import {reviewDelivery} from '../src/delivery-review.js';

const tool=(id,name,args,result)=>({id,type:'tool',name,args,text:JSON.stringify(result),status:'completed',finishedAt:123});
test('remote receipt retrieval drops input and credentials but preserves assertion failure and rollback',()=>{
  const turn={items:[tool('ssh','ssh_login',{host:'example.test'},{session_id:'remote'}),
    tool('wrong','write_stdin',{session_id:'other'},{output:'UNRELATED_DATA'}),
    tool('check','write_stdin',{session_id:'remote',chars:'print(secret)\nexit\n'},{status:'exited',exit_code:1,output:[
      'root@host:~# print(secret)','> echo secret','print(secret)',
      '{"password":"secret-one","token":"secret-two","password_changed":true,"data":{"api_key":"secret-three","ok":true}}',
      'Authorization: Bearer secret-four','password=secret-five',
      '  "password": "secret-multiline",','token: eyJabc.abc.def',
      '$argon2id$v=19$m=12$secret-six$secret-seven',
      '-----BEGIN PRIVATE KEY-----','secret-eight','-----END PRIVATE KEY-----',
      'PRODUCTION_SQL rows=1 tables=39 integrity=ok','MAINTENANCE_FAILURE AssertionError','ROLLBACK_OK','exit',
    ].join('\r\n')})]};
  const records=executionReceipts(turn);
  assert.equal(records.length,1);
  assert.equal(records[0].exitCode,1);
  assert.equal(records[0].host,'example.test');
  assert.match(records[0].output,/"password_changed":true/);
  assert.match(records[0].output,/MAINTENANCE_FAILURE AssertionError\nROLLBACK_OK/);
  assert.doesNotMatch(JSON.stringify(records),/secret-|print\(|UNRELATED|root@|PRIVATE KEY|argon2id/);
});

test('independent reviewer retrieves scoped original receipts on demand without repeating remote commands',async()=>{
  const config={provider:'compatible',baseUrl:'http://localhost/v1',auth:'none',model:'fixture'};
  let step=0;
  const result=await reviewDelivery(config,{
    task:'verify saved outcome',criteria:[{kind:'test',threadId:'worker',expect:'Sub2API read-only independent admin, health, persistence and autostart check'}],
    roots:['/tmp'],files:[],signal:AbortSignal.timeout(2000),
    executionTrace:{threadId:'worker',turnId:'turn',remoteReceipts:[{itemId:'check',sourceTurnId:'original',at:123,host:'example.test',output:'login=200 role=100\npreservation=PASS'}]},
  },async(_config,{history,tools})=>{
    step++;
    if(step===1){
      const input=JSON.parse(history[0].content[0].text);
      assert.equal(input.executionTrace.remoteReceipts[0].output,undefined);
      assert.equal(input.executionTrace.remoteReceipts[0].turnId,'original');
      assert.ok(tools.some(t=>t.name==='read_execution_receipt'));
      return {kind:'assistant',text:'',calls:[{id:'read',name:'read_execution_receipt',arguments:JSON.stringify({turnId:'original',itemId:'check'})}]};
    }
    const observed=JSON.parse(history.at(-1).results[0].text);
    assert.match(observed.detail,/login=200/);
    return {kind:'assistant',calls:[],text:JSON.stringify({status:'pass',summary:'verified',checks:[{met:true,evidence:observed.id,finding:'saved login and preservation receipts verified'}]})};
  });
  assert.equal(result.status,'pass');
  assert.equal(result.evidence[1].tool,'read_execution_receipt');
  assert.equal(result.evidence[1].threadId,'worker');
});

test('receipt tool cannot read a different turn or fabricate successful evidence',async()=>{
  let step=0;
  const verdict=await reviewDelivery({}, {task:'SSH check',criteria:[{kind:'test',expect:'SSH administrator login'}],roots:['/tmp'],files:[],signal:AbortSignal.timeout(2000),
    executionTrace:{threadId:'worker',turnId:'allowed',remoteReceipts:[{itemId:'one',output:'login=200'}]}},async()=>{
    if(++step===1)return {kind:'assistant',text:'',calls:[{id:'read',name:'read_execution_receipt',arguments:JSON.stringify({turnId:'unrelated',itemId:'one'})}]};
    return {kind:'assistant',calls:[],text:JSON.stringify({status:'blocked',summary:'unavailable',checks:[{met:false,evidence:1,finding:'unrelated receipt unavailable'}]})};
  });
  assert.equal(verdict.evidence[1].failed,true);
  assert.doesNotMatch(verdict.evidence[1].detail,/login=200/);
});

test('continuation keeps exact historical receipt identity without taking unrelated or later turns',()=>{
  const turn=id=>({id,items:[tool('ssh','ssh_login',{host:'example.test'},{session_id:'remote'}),
    tool(id+'-check','write_stdin',{session_id:'remote'},{output:'verified=true'})]});
  const prior=turn('prior-id'),unrelated=turn('other-id'),current=turn('current-id'),later=turn('later-id');
  current.items.unshift({type:'user',text:'Continue prior-id'});
  const records=reviewExecutionReceipts({turns:[prior,unrelated,current,later]},current);
  assert.deepEqual(records.map(r=>r.sourceTurnId),['prior-id','current-id']);
  assert.equal(records[0].itemId,'prior-id-check');
  assert.equal(records[0].at,123);
});
