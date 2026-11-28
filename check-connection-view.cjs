const test = require('node:test');
const assert = require('node:assert/strict');
require('./addon/connectionView.js');

function fakeWindow() {
    class Element {
        constructor() { this.children=[];this.dataset={};this.events={}; }
        appendChild(n) { this.children.push(n);n.parent=this; }
        replaceChildren() { for(const n of this.children) n.parent=null;this.children=[]; }
        remove() { if(this.parent) this.parent.children=this.parent.children.filter(n=>n!==this);this.parent=null; }
        get isConnected() { return Boolean(this.parent); }
        addEventListener(type,fn) { this.events[type]=fn; }
        setAttribute() {}
        focus() {}
    }
    return {URL,document:{documentElement:new Element(),createElementNS:()=>new Element()},
        focus(){},addEventListener(){},removeEventListener(){}};
}
const tick = () => new Promise(resolve=>setImmediate(resolve));
function click(v,action) {
    const button=v.session.actions.children.find(el=>el.dataset.action===action);
    assert.ok(button,'available action '+action);
    button.events.click();
}
test('first invitation does not begin login; separate consent, browser, manual claim and queue restart',async()=>{
    const f=fakeWindow(),trace=[];
    const url='https://pan.baidu.com/union/oauth/authorize?fixture';
    const c={beginAuthorization:async()=>{trace.push('begin');return {state:'pending',url};},
        completeAuthorization:async()=>{trace.push('check');return {state:'ready'};},cancel:()=>trace.push('cancel')};
    const view=new BaiduArchiveConnectionView({connection:c,openURL:u=>trace.push(u),onReady:()=>trace.push('queue')});
    view.show(f,{state:'login'},{invite:true}); assert.equal(view.session.state,'invite');
    click(view,'setup');assert.equal(view.session.state,'login');assert.deepEqual(trace,[]);
    click(view,'authorize');await tick();
    assert.equal(view.session.state,'pending'); assert.deepEqual(trace,['begin',url]);
    assert.ok(!view.session.status.textContent.includes('https'));
    click(view,'complete');await tick();assert.equal(view.session.state,'ready');
    click(view,'dismiss');assert.deepEqual(trace,['begin',url,'check','queue']);
});
test('untrusted URL is not opened and late completion after cancel is ignored',async()=>{
    const f=fakeWindow(),trace=[];
    let done;
    const c={beginAuthorization:()=>new Promise(r=>done=r),cancel:()=>trace.push('cancel')};
    const v=new BaiduArchiveConnectionView({connection:c,openURL:()=>trace.push('open')});
    v.show(f,{state:'login'});click(v,'authorize');done({state:'pending',url:'https://pan.baidu.com.example.invalid/union/oauth/authorize'});
    await tick();assert.equal(v.session.state,'error');assert.deepEqual(trace,[]);
    click(v,'renew');click(v,'dismiss');done({state:'pending',url:'https://pan.baidu.com/union/oauth/authorize?fixture'});
    await tick();assert.equal(v.session,null);assert.deepEqual(trace,['cancel']);
});
test('expiry asks for a new official link and redacts unexpected CLI content',async()=>{
    const f=fakeWindow();
    const c={beginAuthorization:async()=>({state:'expired'}),status:async()=>({state:'error',message:'https://do-not-display.invalid/token=nothing'})};
    const v=new BaiduArchiveConnectionView({connection:c});
    v.show(f,{state:'login'});click(v,'authorize');await tick();assert.equal(v.session.state,'expired');
    const w=new BaiduArchiveConnectionView({connection:c});
    w.show(f);await tick();assert.equal(w.session.state,'error');assert.ok(!w.session.status.textContent.includes('token'));
});
test('external official login discovered by manual status check resumes paused backups once',async()=>{
    let resumed=0;
    const f=fakeWindow(), c={status:async()=>({state:'ready'})};
    const v=new BaiduArchiveConnectionView({connection:c,onReady:()=>resumed++});
    v.show(f);await tick();
    assert.equal(v.session.state,'ready');assert.equal(resumed,1);
    v.show(f);await tick();assert.equal(resumed,1);
});

test('an expired credential replaces a previously ready panel and a new successful authorization signals again',async()=>{
    let ready=0;
    const f=fakeWindow(), url='https://pan.baidu.com/union/oauth/authorize?fixture';
    const conn={status:async()=>({state:'ready'}),beginAuthorization:async()=>({state:'pending',url}),
        completeAuthorization:async()=>({state:'ready'})};
    const v=new BaiduArchiveConnectionView({connection:conn,onReady:()=>ready++,openURL(){}});
    v.show(f); await tick(); assert.equal(ready,1);
    v.show(f,{state:'login'}); assert.equal(v.session.state,'login');
    click(v,'authorize'); await tick();
    click(v,'complete'); await tick();
    assert.equal(v.session.state,'ready'); assert.equal(ready,2);
});

test('fresh install opens only the pinned CLI guide on request and rechecks before offering authorization', async () => {
    let checks=0;
    const opened=[];
    const connection={status:async()=>++checks===1 ? {state:'cliRequired', reason:'missing'} : {state:'login'}};
    const view=new BaiduArchiveConnectionView({connection,openURL:url=>opened.push(url)});
    view.show(fakeWindow()); await tick();
    assert.equal(view.session.state,'cliRequired'); assert.equal(checks,1); assert.deepEqual(opened,[]);
    const hasLogin=()=>view.session.actions.children.some(b=>b.dataset.action==='authorize');
    assert.equal(hasLogin(),false);
    click(view,'install-guide'); await tick();
    assert.deepEqual(opened,['https://github.com/baidu-netdisk/bdpan-storage/blob/68cf5c7ba3246036ca350af96d4123de459c22b3/skills/baidu-drive/SKILL.md#安装']);
    assert.equal(view.session.state,'cliRequired'); assert.equal(checks,1);
    click(view,'check'); await tick();
    assert.equal(checks,2); assert.equal(hasLogin(),true); assert.doesNotMatch(view.session.help.textContent,/随附/);
});

test('picker cancellation, an incompatible selected file, and a verified signed-in file remain separate', async () => {
    const files=[null,'/example/wrong-bdpan','/example/verified-bdpan'], checked=[];
    let ready=0;
    const connection={setCLIPath:async path=>{
        checked.push(path);
        return checked.length===1 ? {state:'cliRequired',reason:'architecture',message:'请选择 Intel 版本。'} : {state:'ready'};
    }};
    const view=new BaiduArchiveConnectionView({connection,pickCLI:async()=>files.shift(),onReady:()=>ready++});
    view.show(fakeWindow(),{state:'cliRequired',reason:'unverified',message:'文件版本未通过校验。'},{invite:true});
    click(view,'choose-cli'); await tick();
    assert.equal(view.session.state,'cliRequired'); assert.equal(view.session.status.textContent,'文件版本未通过校验。'); assert.deepEqual(checked,[]);
    click(view,'choose-cli'); await tick();
    assert.equal(view.session.state,'cliRequired'); assert.equal(view.session.status.textContent,'请选择 Intel 版本。'); assert.equal(ready,0);
    click(view,'choose-cli'); await tick();
    assert.equal(view.session.state,'ready'); assert.deepEqual(checked,['/example/wrong-bdpan','/example/verified-bdpan']); assert.equal(ready,1);
});

test('unavailable CLI during login replaces the authorization screen without launching a browser', async () => {
    const opened=[];
    const connection={beginAuthorization:async()=>({state:'cliRequired',reason:'platform',message:'此平台不兼容。'})};
    const view=new BaiduArchiveConnectionView({connection,openURL:url=>opened.push(url)});
    view.show(fakeWindow(),{state:'login'}); click(view,'authorize'); await tick();
    assert.equal(view.session.state,'cliRequired'); assert.equal(view.session.status.textContent,'此平台不兼容。');
    assert.deepEqual(opened,[]);
    assert.deepEqual(view.session.actions.children.map(b=>b.dataset.action),['install-guide','check','dismiss']);
});

test('an external CLI error replaces a stale ready panel, and checking the newly installed CLI resumes once', async () => {
    let ready=0;
    const window=fakeWindow(), view=new BaiduArchiveConnectionView({connection:{status:async()=>({state:'ready'})},onReady:()=>ready++});
    view.show(window); await tick(); assert.equal(ready,1);
    view.show(window,{state:'cliRequired',reason:'missing'},{invite:true});
    assert.equal(view.session.state,'cliRequired');
    click(view,'check'); await tick(); assert.equal(view.session.state,'ready'); assert.equal(ready,2);
});

test('Windows setup offers the pinned vendor zip and an exe picker only after user clicks', async t=>{
    const previous=global.Zotero;
    t.after(()=>{global.Zotero=previous;});
    global.Zotero={isWin:true};
    const events=[];
    const view=new BaiduArchiveConnectionView({connection:{setCLIPath:async p=>{events.push(p);return {state:'login'};}},
        openURL:url=>events.push(url),pickCLI:async()=> 'C:\\Programs\\bdpan.exe'});
    view.show(fakeWindow(),{state:'cliRequired',reason:'missing'});
    assert.match(view.session.help.textContent,/Windows x64/);
    assert.deepEqual(events,[]);
    click(view,'install-guide'); await tick();
    assert.deepEqual(events,['https://issuecdn.baidupcs.com/issue/netdisk/ai-bdpan/win/3.9.0/bdpan-3.9.0-windows-amd64.zip']);
    click(view,'choose-cli'); await tick();
    assert.equal(events[1],'C:\\Programs\\bdpan.exe'); assert.equal(view.session.state,'login');
});
