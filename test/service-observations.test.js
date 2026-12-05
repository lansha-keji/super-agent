import test from 'node:test';
import assert from 'node:assert/strict';
import {serviceObservations} from '../src/service-observations.js';

const tool=(name,args,result,status='completed')=>({type:'tool',id:name,name,args,status,finishedAt:123,text:JSON.stringify(result)});
test('remote review retains typed administrator and settings receipts without command input or secrets',()=>{
  const items=[tool('ssh_login',{host:'example.test'},{session_id:'remote'}),
    tool('write_stdin',{session_id:'remote',chars:'role root\nsecret-command\n'},{exit_code:0,output:[
      'root@host:~# secret-command',
      'role root', // echoed input is not evidence
      '/app running=true health=healthy restart=unless-stopped',
      '/api/v1/auth/me HTTP 200 code 0',
      'role admin',
      'required False version v2026.06.10',
      'settings {"registration_enabled":false,"payment_enabled":false,"api_key":"secret-value","site_name":"secret-value"}',
      '{"success":true,"data":{"version":"v1.0.0-rc.52","token":"secret-value"}}',
      '600 /opt/app/admin-credentials.json',
      '{"password":"secret-value","unrelated":true}',
      'echo role admin',
      '> role user',
    ].join('\r\n')})];
  const observations=serviceObservations({items});
  assert.equal(observations.length,1);
  const receipt=observations[0];
  assert.equal(receipt.host,'example.test');
  assert.equal(receipt.exitCode,0);
  assert.equal(receipt.checks.length,7);
  assert.deepEqual(receipt.checks[1],{line:4,path:'/api/v1/auth/me',httpStatus:200,code:0});
  assert.deepEqual(receipt.checks[2],{line:5,role:'admin'});
  assert.deepEqual(receipt.checks[4],{line:7,registration_enabled:false,payment_enabled:false});
  assert.doesNotMatch(JSON.stringify(observations),/secret-|root@|"root"|unrelated|"user"|api_key/);
});

test('remote receipts stay session-scoped and retain a later command failure',()=>{
  const checks=serviceObservations({items:[
    tool('ssh_login',{host:'example.test'},{session_id:'remote'}),
    tool('write_stdin',{session_id:'other'},{output:'role admin'}),
    tool('write_stdin',{session_id:'remote'},{exit_code:1,output:'/api/health HTTP 503 code 12\n{"status":"unhealthy"}'},'failed'),
  ]});
  assert.equal(checks.length,1);
  assert.equal(checks[0].exitCode,1);
  assert.equal(checks[0].checks[0].httpStatus,503);
  assert.equal(checks[0].checks[1].status,'unhealthy');
});

test('container receipts retain exact image, port scope and mounts, not extra Docker fields',()=>{
  const image='registry.example/app@sha256:'+'a'.repeat(64);
  const output='/app ref='+image+' ports='+JSON.stringify({'8080/tcp':[{HostIp:'127.0.0.1',HostPort:'8080',Token:'secret-value'}],'5432/tcp':null,Password:'secret-value'})+' /opt/app/data:/data Token=secret-value';
  const observations=serviceObservations({items:[
    tool('ssh_login',{host:'example.test'},{session_id:'remote'}),
    tool('write_stdin',{session_id:'remote'},{output}),
  ]});
  assert.deepEqual(observations[0].checks[0],{line:1,container:'/app',image,
    ports:{'8080/tcp':[{host:'127.0.0.1',port:'8080'}],'5432/tcp':null},mounts:['/opt/app/data:/data']});
  assert.doesNotMatch(JSON.stringify(observations),/secret-value|Token|Password/);
});

test('equivalent compact remote formats preserve API facts and Docker state without query values',()=>{
  const image='app@sha256:'+'b'.repeat(64);
  const output=[
    '/app '+image+' running=true healthy restart=unless-stopped ports={"8080/tcp":[{"HostIp":"127.0.0.1","HostPort":"8080"}]} mounts=/opt/app/data:/data',
    '/api/auth/me 200 0 {"role":"admin","token":"secret-value"}',
    '/api/accounts?token=secret-value 200 0 {"total":0,"password":"secret-value"}',
    '/health 503 None {"status":"unhealthy"}',
  ].join('\n');
  const checks=serviceObservations({items:[tool('ssh_login',{host:'example.test'},{session_id:'remote'}),
    tool('write_stdin',{session_id:'remote'},{output})]})[0].checks;
  assert.equal(checks.length,4);
  assert.equal(checks[0].health,'healthy');
  assert.equal(checks[0].running,true);
  assert.equal(checks[0].restart,'unless-stopped');
  assert.deepEqual(checks[0].mounts,['/opt/app/data:/data']);
  assert.deepEqual(checks[1],{line:2,path:'/api/auth/me',httpStatus:200,code:0,role:'admin'});
  assert.deepEqual(checks[2],{line:3,path:'/api/accounts',httpStatus:200,code:0,total:0});
  assert.equal(checks[3].httpStatus,503);
  assert.doesNotMatch(JSON.stringify(checks),/secret-value|token|password/);
});
