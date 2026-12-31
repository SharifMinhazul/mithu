import assert from 'node:assert/strict';
import { test } from 'node:test';
import { R2Read } from '../src/r2-read.js';
import { parseConfig } from '../src/config.js';
const cfg = {r2ReadEnabled:true,r2Account:'a'.repeat(32),r2Bucket:'test-bucket',r2AccessKey:'fake-key',r2SecretKey:'fake-secret'};
const q = (op,field='',limit=5) => ({op,field,limit,collection:'',filter:'',projection:'',sort:'',pipeline:''});
test('R2 is disabled by default and only uses the configured bucket and read commands', async () => {
  assert.equal(parseConfig({}).cfg.r2ReadEnabled,false);
  assert.ok(parseConfig({R2_READ_ENABLED:'true'}).errors.length);
  const calls=[];
  const r=new R2Read({cfg,createClient:(options)=>({
    async send(cmd) {
      calls.push([cmd.constructor.name,cmd.input]);
      assert.equal(options.endpoint,'https://'+'a'.repeat(32)+'.r2.cloudflarestorage.com');
      if(cmd.constructor.name==='HeadObjectCommand') return {ContentLength:5,ContentType:'text/plain',LastModified:new Date('2026-12-27T14:00:00Z')};
      if(cmd.constructor.name==='ListObjectsV2Command') return {Contents:[{Key:'example.txt',Size:5}],IsTruncated:false};
      if(cmd.constructor.name==='GetObjectCommand') return {Body:(async function*(){yield Buffer.from('hello')})()};
      throw new Error('write path forbidden');
    },
    destroy(){}
  })});
  const by=await r.query(q('r2_head','example.txt'),{allowed:()=>true});
  assert.equal(by.rows[0].exists,true);
  assert.equal((await r.query(q('r2_list'),{allowed:()=>true})).rows.length,1);
  assert.equal((await r.query(q('r2_read_text','example.txt'),{allowed:()=>true})).rows[0].data,'hello');
  assert.deepEqual(calls.map(x=>x[0]),['HeadObjectCommand','ListObjectsV2Command','HeadObjectCommand','GetObjectCommand']);
  assert.ok(calls.every(x=>x[1].Bucket==='test-bucket'));
  for(const query of [q('put_object','x'),q('delete_object','x'),q('r2_head','https://example.com/x'),{...q('r2_head','x'),collection:'different-bucket'}]) assert.equal((await r.query(query,{allowed:()=>true})).ok,false);
  assert.equal((await r.query(q('r2_head','x'),{allowed:()=>false})).error,'r2_revoked');
  assert.equal(calls.length,4);
});
test('R2 refuses binary or large bodies without downloading them, and never exposes a raw error', async () => {
  const calls=[];
  const r=new R2Read({cfg,createClient:()=>({async send(cmd){calls.push(cmd.constructor.name);return {ContentType:'image/png',ContentLength:90000}},destroy(){}})});
  const v=await r.query(q('r2_read_text','image.png'),{allowed:()=>true});
  assert.equal(v.rows[0].contentShown,false);
  assert.deepEqual(calls,['HeadObjectCommand']);
  const no=new R2Read({cfg:{...cfg,r2ReadEnabled:false},createClient:()=>{throw Error('not called')}});
  assert.equal((await no.query(q('r2_head','x'),{allowed:()=>true})).error,'r2_not_configured');
});
