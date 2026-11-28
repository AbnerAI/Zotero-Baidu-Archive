const test = require('node:test');
const assert = require('node:assert/strict');
require('./addon/baiduConnection.js');
const testURL='https://pan.baidu.com/union/oauth/authorize?response_type=cli&client_id=sample&redirect_uri=http%3A%2F%2Flocalhost%3A8902%2Fbaidu%2Foauth&state=sample&key=ephemeral-test-only';
function fixture(...responses) {
    const calls=[];
    const backend={getCLI:async()=>'pinned-bdpan',run:async(cli,args,_,spawned)=>{
        calls.push(args); const next=responses.shift();
        if(typeof next==='function') return next(spawned);
        return {code:next.status?1:0,stdout:JSON.stringify(next.status?{code:1,data:next}:next),stderr:'sensitive placeholder'};
    }};
    return {auth:new BaiduArchiveConnection(backend),calls};
}
const pending=()=>({status:'authorization_required',auth_url:testURL,expires_at:new Date(Date.now()+60000).toISOString()});
test('passive and confirmed first-use protocol prints no secrets and never automatically claims',async()=>{
    const {auth,calls}=fixture({authenticated:false,has_valid_token:false},pending(),{status:'confirmation_required'},
        {code:0,data:{status:'authenticated',other:'sensitive placeholder'}},{authenticated:true,has_valid_token:true,other:'hidden'});
    assert.deepEqual(await auth.status(),{state:'login'});
    assert.equal(calls[0][0],'whoami'); assert.ok(!calls[0].includes('--auth-confirmed'));
    assert.equal((await auth.completeAuthorization()).state,'login'); assert.equal(calls.length,1);
    const ask=auth.beginAuthorization();const doubleClick=auth.beginAuthorization();assert.equal(ask,doubleClick);
    assert.deepEqual(await ask,{state:'pending',url:testURL}); assert.equal(calls[1][0],'login');assert.ok(calls[1].includes('--auth-confirmed'));
    assert.equal((await auth.completeAuthorization()).state,'pending');assert.ok(!calls[2].includes('--auth-confirmed'));
    assert.deepEqual(await auth.completeAuthorization(),{state:'ready'});assert.deepEqual(await auth.status(),{state:'ready'});
    assert.equal(auth.pending,null);
});
test('malformed status and official endpoint impostors never open a URL',async()=>{
    for(const link of [testURL.replace('localhost%3A8902','elsewhere.test'),testURL+'&response_type=token','http://pan.baidu.com/union/oauth/authorize?response_type=cli','https://pan.baidu.com.evil.test/union/oauth/authorize?response_type=cli','https://user@pan.baidu.com/union/oauth/authorize?response_type=cli','https://pan.baidu.com/other?response_type=cli','https://pan.baidu.com/union/oauth/authorize?response_type=token']){
        const x=fixture({...pending(),auth_url:link});const r=await x.auth.beginAuthorization();assert.equal(r.state,'error');assert.equal(r.url,undefined);
    }
    const x=fixture({authenticated:true},{status:'upgrade_required',message:'sensitive placeholder'});
    assert.equal((await x.auth.status()).state,'error'); assert.ok(!JSON.stringify(await x.auth.beginAuthorization()).includes('sensitive placeholder'));
});
test('expiry, cancel and timeout cannot start a claim or retain a stale URL',async()=>{
    const x=fixture(pending(),pending());await x.auth.beginAuthorization();x.auth.pending.expiresAt=0;
    assert.equal((await x.auth.completeAuthorization()).state,'expired');assert.equal(x.calls.length,1);
    await x.auth.beginAuthorization();x.auth.cancel();assert.equal((await x.auth.completeAuthorization()).state,'login');assert.equal(x.calls.length,2);
    let killed=0;
    const hang=fixture(spawned=>new Promise(resolve=>{spawned({kill:async()=>{killed++;resolve({code:-1,stdout:'',stderr:''});}});}));
    hang.auth.timeoutMS=10;const stalled=await hang.auth.status();assert.equal(stalled.state,'error');assert.equal(killed,1);
    const cancelled=fixture(spawned=>new Promise(resolve=>{spawned({kill:async()=>{killed++;resolve({code:-1,stdout:'',stderr:''});}});}));
    const running=cancelled.auth.beginAuthorization();await Promise.resolve();cancelled.auth.cancel();assert.equal((await running).state,'login');assert.equal(killed,2);
});
