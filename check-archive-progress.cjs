const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
require('./addon/progress.js');
const library = new Map();
const {archiveFromMenu, formatSize, cancelWaitingArchives, resumeArchiveQueue} = vm.runInNewContext(
    readFileSync(require.resolve('./addon/bootstrap.js'), 'utf8') + '\n;({archiveFromMenu,formatSize,cancelWaitingArchives,resumeArchiveQueue})',
    {BaiduTransferView, Zotero:{logError(){},Collections:{getByLibraryAndKeyAsync:async (_library,key)=>library.get(key)}}}
);

function testWindow() {
    class Element {
        children = [];
        style = {};
        events = {};
        constructor(tag) { this.tag = tag; }
        appendChild(node) { node.parentElement = this; this.children.push(node); }
        remove() {
            if (!this.parentElement) return;
            this.parentElement.children = this.parentElement.children.filter(node => node !== this);
            this.parentElement = null;
        }
        querySelector(tag) { return this.children.find(node => node.tag === tag); }
        addEventListener(type, fn) { this.events[type] = fn; }
        setAttribute() {}
        removeAttribute() {}
    }
    const root = new Element('window');
    return {document:{documentElement:root, createElementNS:(_ns,tag)=>new Element(tag),
        getElementById:id=>root.children.find(node=>node.id===id)},
        confirm:()=>true, setTimeout, clearTimeout, setInterval, clearInterval};
}

function archiveState(process) {
    return {enabled:true, waitingArchives:[], archiveCards:new Set(), badges:{start(){},finish(){},setWaiting(){}}, column:{refresh(){}},
        core:{archiveCollection:process}};
}
const collection = {id:1,key:'A',libraryID:1,name:'测试分类'};
library.set(collection.key,collection);
const baseReport = {archived:1, archivedBytes:20_000_000, bytes:19_000_000,
    alreadyArchived:1, shared:1, skipped:0, errors:[]};

test('archive stays visible throughout a long transfer, shows verified MB, and closes 10s after completion', async t => {
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win = testWindow();
    const gate = Promise.withResolvers();
    const state = archiveState(async (_collection, update) => {
        update({stage:'upload', total:4, archivedBytes:20_000_000, releasedBytes:19_000_000});
        return gate.promise;
    });
    const job = archiveFromMenu(state,collection,win);
    await new Promise(resolve=>setImmediate(resolve));
    const card = state.archiveView;
    assert.match(card.stats.textContent,/本次已归档 20 MB · 已释放 19 MB/);
    t.mock.timers.tick(30_000);
    assert.ok(card.root.parentElement);
    gate.resolve({...baseReport,skipped:1});
    await job;
    assert.equal(card.head.textContent,'部分归档 · 测试分类');
    assert.match(card.stats.textContent,/本次已归档 20 MB（1 个文件）/);
    assert.match(card.stats.textContent,/占用 19 MB/);
    t.mock.timers.tick(9999);
    assert.ok(card.root.parentElement);
    t.mock.timers.tick(1);
    assert.equal(card.root.parentElement,null);
    assert.equal(state.archiveView,null);
});

for (const [name, fields, expected] of [
    ['completed',{},/本次已归档/],
    ['already in the cloud',{archived:0,archivedBytes:0,bytes:0,alreadyArchived:3},/原已仅云端 3 个/],
    ['all skipped',{archived:0,archivedBytes:0,bytes:0,skipped:3},/跳过 3 个/],
    ['partly archived with errors',{errors:[{key:'PART',message:'传输中断'}]},/传输中断/],
    ['no files archived after verification errors',{archived:0,archivedBytes:0,bytes:0,
        errors:[{key:'FAIL',message:'校验失败'}]},/校验失败/],
    ['stopped',{cancelled:true},/本次已归档/]
]) {
    test('terminal category summary closes within ten seconds: '+name,async t=>{
        t.mock.timers.enable({apis:['setTimeout','setInterval']});
        const state=archiveState(async()=>({...baseReport,...fields}));
        const win=testWindow(), result=await archiveFromMenu(state,collection,win);
        const card=state.archiveView;
        assert.ok(card.root.parentElement); assert.equal(card.toggle.textContent,'关闭');
        assert.match(card.stats.textContent,expected);
        t.mock.timers.tick(10_000);
        assert.equal(card.root.parentElement,null);
        assert.equal(state.archiveView,null); assert.equal(state.archiveCards.size,0);
        assert.equal(state.lastResult,result);
    });
}

test('a manual close or a previous archive deadline cannot dismiss a later active transfer',async t=>{
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win=testWindow(), state=archiveState(async()=>baseReport);
    await archiveFromMenu(state,collection,win);
    const first=state.archiveView;
    first.toggle.events.click();
    assert.equal(first.root.parentElement,null);
    const gate=Promise.withResolvers();
    state.core.archiveCollection=()=>gate.promise;
    const later=archiveFromMenu(state,collection,win), card=state.archiveView;
    t.mock.timers.tick(30_000);
    assert.equal(state.archiveView,card); assert.ok(card.root.parentElement);
    gate.reject(Error('读取归档清单失败'));
    await assert.rejects(later,/读取归档清单失败/);
    assert.match(card.head.textContent,/归档失败/);
    assert.match(card.stats.textContent,/读取归档清单失败/);
    t.mock.timers.tick(10_000);
    assert.equal(card.root.parentElement,null); assert.equal(state.archiveCards.size,0);
});

test('stopping during collection lookup leaves no live progress card',async t=>{
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win=testWindow(), state=archiveState(()=>assert.fail('Stopped job reached file operations'));
    const job=archiveFromMenu(state,collection,win), card=state.archiveView;
    state.enabled=false;
    assert.equal((await job).cancelled,true);
    t.mock.timers.tick(10_000);
    assert.equal(card.root.parentElement,null);
    assert.equal(state.archiveView,null);
});

test('decimal size labels switch units at KB, MB and GB thresholds',()=>{
    const expected = [[0,'0 B'],[999,'999 B'],[1000,'1 KB'],[1_000_000,'1 MB'],
        [20_000_000,'20 MB'],[1_000_000_000,'1 GB'],[2_000_000_000,'2 GB'],[2_500_000_000,'2.5 GB']];
    for (const [bytes, label] of expected) assert.equal(formatSize(bytes),label);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
function collect(key, id) {
    const item = {key,id,libraryID:1,name:'分类'+key};
    library.set(key,item);
    return item;
}

test('FIFO confirms each distinct request once, keeps each result for 10s, survives a job failure, and preserves scope',async t=>{
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win = testWindow(), confirmations = [];
    win.confirm = prompt => { confirmations.push(prompt); return true; };
    const b = collect('B',2), c = collect('C',3);
    const pending = [], calls = [], waiting = [];
    const state = archiveState((item,_progress,options)=>{
        calls.push([item.key,options.restoredOnly]);
        const gate = Promise.withResolvers(); pending.push(gate);
        return gate.promise;
    });
    state.badges.setWaiting = collections => waiting.push(Array.from(collections,item=>item.key));
    const first = archiveFromMenu(state,collection,win);
    const second = archiveFromMenu(state,b,win);
    assert.equal(archiveFromMenu(state,{...b},win),second);
    assert.equal(archiveFromMenu(state,collection,win),first);
    const third = archiveFromMenu(state,c,win,{restoredOnly:true});
    const firstCard = state.archiveView;
    assert.match(firstCard.waiting.textContent,/等待归档 2 个分类 · 分类B、分类C/);
    assert.equal(confirmations.length,3);
    assert.match(confirmations[2],/仅重新归档/);
    await tick();
    assert.deepEqual(calls,[['A',false]]);
    pending[0].resolve(baseReport);
    await first; await tick();
    const secondCard = state.archiveView;
    assert.equal(state.activeArchive,second);
    assert.deepEqual(calls,[['A',false],['B',false]]);
    assert.deepEqual(waiting.at(-1),['C']);
    assert.ok(firstCard.root.parentElement);
    assert.match(secondCard.waiting.textContent,/等待归档 1 个分类 · 分类C/);
    t.mock.timers.tick(6_000);
    const failed = assert.rejects(second,/读取失败/);
    pending[1].reject(Error('读取失败'));
    await failed; await tick();
    assert.deepEqual(calls,[['A',false],['B',false],['C',true]]);
    assert.equal(state.activeArchive,third);
    assert.deepEqual(waiting.at(-1),[]);
    t.mock.timers.tick(4_000);
    assert.equal(firstCard.root.parentElement,null);
    assert.ok(secondCard.root.parentElement);
    assert.match(secondCard.stats.textContent,/读取失败/);
    assert.ok(state.archiveView.root.parentElement);
    t.mock.timers.tick(6_000);
    assert.equal(secondCard.root.parentElement,null);
    assert.ok(state.archiveView.root.parentElement);
    assert.equal(state.archiveCards.size,1);
    assert.equal(state.activeArchive,third);
    pending[2].resolve(baseReport);
    await third;
    assert.equal(state.activeArchive,null);
    t.mock.timers.tick(10_000);
    assert.equal(state.archiveCards.size,0);
});

test('deleted queued collections are skipped, and stopping cancels all waiting jobs without starting them',async t=>{
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win = testWindow(), removed = collect('REMOVED',7), keep = collect('NEXT',8);
    const gates = [], calls = [];
    const state = archiveState((item,_progress,options)=>{
        const gate=Promise.withResolvers(); gates.push(gate); calls.push({item,options});
        return gate.promise;
    });
    const first = archiveFromMenu(state,collection,win);
    const second = archiveFromMenu(state,removed,win);
    const third = archiveFromMenu(state,keep,win);
    library.delete(removed.key);
    await tick();
    gates[0].resolve(baseReport);
    await first;
    assert.equal((await second).cancelled,true);
    await tick();
    assert.deepEqual(calls.map(call=>call.item.key),['A','NEXT']);
    const skipped=[...state.archiveCards].find(card=>card.head.textContent.includes('已跳过'));
    assert.ok(skipped?.root.parentElement);
    t.mock.timers.tick(10_000);
    assert.equal(skipped.root.parentElement,null); assert.ok(state.archiveView.root.parentElement);
    const shutdownWaiting = archiveFromMenu(state,collection,win,{restoredOnly:true});
    state.enabled=false;
    cancelWaitingArchives(state);
    assert.equal((await shutdownWaiting).cancelled,true);
    assert.equal(calls[1].options.shouldStop(),true);
    gates[1].resolve({...baseReport,cancelled:true});
    await third;
    assert.equal(state.activeArchive,null);
    assert.deepEqual(calls.map(call=>call.item.key),['A','NEXT']);
    for(const card of state.archiveCards) card.destroy();
});

for (const thrown of [false,true]) {
    test('authentication loss preserves waiting jobs and login resumes FIFO once; thrown='+thrown,async t=>{
        t.mock.timers.enable({apis:['setTimeout','setInterval']});
        const win = testWindow(), next=collect('WAITS',10), last=collect('LATER',11), trace=[];
        let offeredLogin=0;
        const state = archiveState(async item=>{
            trace.push(item.key);
            if (item===collection) {
                if (thrown) throw Object.assign(Error('请登录'),{code:'BAIDU_AUTH_REQUIRED'});
                return {...baseReport,needsAuthorization:true,errors:[{key:'A',message:'请登录'}]};
            }
            return baseReport;
        });
        const loginPanel=win.document.createElementNS(null,'login');
        state.connectionView={show(){
            offeredLogin++;
            if(!loginPanel.parentElement) win.document.documentElement.appendChild(loginPanel);
        }};
        const a=archiveFromMenu(state,collection,win);
        const b=archiveFromMenu(state,next,win);
        if (thrown) await assert.rejects(a,/请登录/); else await a;
        assert.deepEqual(trace,['A']);
        assert.equal(state.archiveNeedsLogin,true);
        assert.equal(state.activeArchive,null);
        assert.equal(offeredLogin,1);
        assert.ok(!state.archiveView.waiting.hidden);
        assert.match(state.archiveView.waiting.textContent,/等待百度登录.*分类WAITS/);
        t.mock.timers.tick(10_000);
        await tick();
        assert.equal(state.archiveView,null); assert.equal(state.archiveCards.size,0);
        assert.equal(loginPanel.parentElement,win.document.documentElement);
        assert.equal(state.waitingArchives.length,1); assert.equal(state.archiveNeedsLogin,true);
        assert.equal(offeredLogin,1);
        assert.deepEqual(trace,['A']);
        assert.equal(archiveFromMenu(state,next,win),b);
        const c=archiveFromMenu(state,last,win);
        assert.equal(offeredLogin,3); // Each explicit user action may reopen the login panel.
        assert.equal(state.waitingArchives.length,2);
        assert.deepEqual(trace,['A']);
        resumeArchiveQueue(state);
        resumeArchiveQueue(state);
        await Promise.all([b,c]);
        assert.deepEqual(trace,['A','WAITS','LATER']);
        assert.equal(state.archiveNeedsLogin,false);
        assert.equal(state.activeArchive,null);
        for (const card of state.archiveCards) card.destroy();
    });
}

test('missing CLI offers installation and preserves the waiting category until the connection is ready',async t=>{
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win=testWindow(), next=collect('WAITINSTALL',43), trace=[], prompts=[];
    const cli={state:'cliRequired',reason:'missing',message:'尚未安装 bdpan。'};
    const state=archiveState(async item=>{
        trace.push(item.key);
        return item===collection ? {...baseReport,archived:0,errors:[{key:'A',message:cli.message}],requiredCLI:cli} : baseReport;
    });
    state.connectionView={show(_win,status){ prompts.push(status); }};
    const current=archiveFromMenu(state,collection,win), queued=archiveFromMenu(state,next,win);
    await current; await tick();
    assert.deepEqual(trace,['A']); assert.equal(prompts[0].state,'cliRequired'); assert.equal(prompts[0].reason,'missing');
    assert.ok(state.archiveNeedsLogin); assert.equal(state.waitingArchives.length,1);
    t.mock.timers.tick(10_000); await tick();
    assert.equal(state.archiveView,null); assert.equal(state.archiveCards.size,0);
    assert.equal(state.archiveNeedsLogin,true); assert.equal(state.waitingArchives.length,1);
    assert.deepEqual(trace,['A']); assert.equal(prompts.length,1);
    resumeArchiveQueue(state); await queued;
    assert.deepEqual(trace,['A','WAITINSTALL']);
    for(const card of state.archiveCards) card.destroy();
});

test('automatic backup retains its pending PDF until an installed CLI can resume the queue',async()=>{
    const item={id:7,key:'FILE',libraryID:1,attachmentLinkMode:2,isAttachment:()=>true,isPDFAttachment:()=>true};
    let stored='["FILE"]', attempts=0, timerCalls=0;
    const prompts=[];
    const {backupQueue}=vm.runInNewContext(readFileSync(require.resolve('./addon/bootstrap.js'),'utf8')+'\n;({backupQueue})',{
        Services:{prefs:{getStringPref:()=>stored,setStringPref:(_k,list)=>{stored=list;}}},
        Zotero:{logError(){},Libraries:{userLibraryID:1},Attachments:{LINK_MODE_LINKED_FILE:2},
            Items:{getByLibraryAndKeyAsync:async()=>item}},
        clearTimeout(){},setTimeout(){timerCalls++;return 1;}
    });
    const queue=backupQueue({async backupItem(){
        attempts++;
        if(attempts===1) throw Object.assign(Error('需安装官方 CLI'),{code:'BAIDU_CLI_REQUIRED',reason:'missing'});
        return {status:'uploaded'};
    }},()=>{},status=>prompts.push(status));
    await queue.flush();
    assert.equal(prompts.length,1); assert.equal(prompts[0].state,'cliRequired'); assert.equal(prompts[0].reason,'missing');
    assert.equal(stored,'["FILE"]'); assert.equal(timerCalls,1);
    await queue.resume();
    assert.equal(attempts,2); assert.equal(stored,'[]'); await queue.stop();
});

test('upgrade resumes the validated private queue once, preserves order and reports it to the UI',async t=>{
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win=testWindow();win.confirm=()=>{throw Error('Queue was already approved');};
    const cols=[collect('PAPER001',15),collect('PAPER002',16)];
    const receipt={version:1,state:'paused',resume:cols.map((c,i)=>({libraryID:1,collectionKey:c.key,restoredOnly:!!i}))};
    const writes=[];
    const resume=vm.runInNewContext(readFileSync(require.resolve('./addon/bootstrap.js'),'utf8')+'\n;resumePausedUpgrade',
      {BaiduTransferView,PathUtils:{join:require('node:path').join}, IOUtils:{
        exists:async()=>true,readJSON:async()=>structuredClone(receipt),writeJSON:async(_,r)=>writes.push(structuredClone(r))},
       Zotero:{getMainWindow:()=>win,Libraries:{userLibraryID:1},logError(){},Collections:{getByLibraryAndKeyAsync:async(_,k)=>library.get(k)}}});
    const calls=[],gate=Promise.withResolvers();
    const state=archiveState(async(col,_progress,opts)=>{
        calls.push([col.key,opts.restoredOnly]);return calls.length===1?gate.promise:baseReport;
    });
    state.core.folder='/test/private-profile/baidu-attachment-archive';
    const run=resume(state,win);
    await tick();assert.equal(state.currentArchiveJob.collection.key,'PAPER001');
    assert.equal(state.waitingArchives[0].collection.key,'PAPER002');
    assert.equal(resume(state,win),run);
    gate.resolve(baseReport);await run;
    assert.deepEqual(calls,[['PAPER001',false],['PAPER002',true]]);
    assert.equal(writes[0].resume.length,1);assert.equal(writes.at(-1).state,'completed');
});

test('failed-only queue keeps the submitted identifiers, intersects current failures and never widens to the full collection', async t=>{
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win=testWindow(), confirmations=[], calls=[], finished=[];
    win.confirm=prompt=>{confirmations.push(prompt);return true;};
    const gate=Promise.withResolvers();
    const state=archiveState(async(_collection,_progress,opts)=>{
        calls.push(opts.retryKeys ? [opts.restoredOnly,...opts.retryKeys] : 'full');
        return calls.length===1 ? gate.promise : baseReport;
    });
    let failures={keys:['PAPER001','PAPER002'],restoredOnly:true};
    state.badges.retryableFailures=()=>failures;
    state.badges.finish=(_collection,_report,opts)=>finished.push(opts);
    const full=archiveFromMenu(state,collection,win);
    const retry=archiveFromMenu(state,collection,win,{retryOnly:true});
    assert.notEqual(retry,full);
    assert.equal(archiveFromMenu(state,collection,win,{retryOnly:true}),retry);
    assert.match(confirmations[1],/仅重试失败清单中的 2 个附件/);
    failures={keys:['PAPER002','PAPER003'],restoredOnly:true};
    gate.resolve(baseReport);
    await Promise.all([full,retry]);
    assert.deepEqual(calls,['full',[true,'PAPER002']]);
    assert.deepEqual(Array.from(finished.at(-1).retryKeys),['PAPER002']);
});

test('missing history or replaced scope cannot turn a failed-only request into a regular archive',async t=>{
    t.mock.timers.enable({apis:['setTimeout','setInterval']});
    const win=testWindow(), state=archiveState(()=>assert.fail('empty retry touched the archive'));
    let failures=null;
    state.badges.retryableFailures=()=>failures;
    assert.equal(archiveFromMenu(state,collection,win,{retryOnly:true}),null);
    failures={keys:['PAPER001'],restoredOnly:true};
    const job=archiveFromMenu(state,collection,win,{retryOnly:true});
    failures={keys:['PAPER001'],restoredOnly:false};
    assert.deepEqual(Array.from((await job).errors),[]);
    assert.match(state.archiveView.stats.textContent,/没有待重试附件/);
});
