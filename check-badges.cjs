const assert = require('node:assert/strict');
const path = require('node:path/posix');
const test = require('node:test');
require('./addon/collectionBadges.js');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { formatSize } = vm.runInNewContext(readFileSync(require.resolve('./addon/bootstrap.js'),'utf8') + '\n;({formatSize})');

test('legacy inference, current file presence, persistent finish and selective re-archive', async () => {
    const col = {libraryID: 1, key:'OLD'};
    const rows = [{ckey:'OLD', akey:'A', source:'attachments:a.pdf'},
                  {ckey:'OLD', akey:'B', source:'attachments:b.pdf'}];
    const files = new Map([['/library/b.pdf', true]]);
    const core = {folder:'/profile', displayPath:p=>'/library/'+p.slice(12), _hasMapping:()=>true, state:{entries:{'1/A':{archived:true,sha256:'a'.repeat(64),
        size:20_000_000,source:rows[0].source,slot:'/library/a.pdf'}}}};
    const env = {core, formatSize, PathUtils:path, IOUtils:{
        exists: p => Promise.resolve(files.has(p)),
        readJSON: p => Promise.resolve(structuredClone(files.get(p))),
        writeJSON: (p, v) => {files.set(p,structuredClone(v)); return Promise.resolve();}
    },Zotero:{
        Libraries:{userLibraryID:1}, Attachments:{LINK_MODE_LINKED_FILE:2, resolveRelativePath:p=>'/library/'+p.slice(12)},
        DB:{queryAsync:async()=>rows}, Notifier:{registerObserver:()=>1, unregisterObserver:()=>{}}
    }};
    const badges = new BaiduArchiveCollectionBadges(env);
    await badges.init();
    const status=()=>badges._status('1/OLD')?.state;
    assert.equal(status(),'cloud');
    badges.setWaiting([col]); assert.equal(status(),'waiting');
    badges.setWaiting([col],true); assert.equal(badges._status('1/OLD').text,'等待登录');
    await badges.start(col); assert.equal(status(),'running');
    badges.setWaiting([]);
    await badges.finish(col,{shared:1,errors:[],skipped:0});
    assert.equal(status(),'archived');
    assert.equal(badges._status('1/OLD').text,'已归档 20 MB');
    const restart = new BaiduArchiveCollectionBadges(env); await restart.init();
    assert.equal(restart._status('1/OLD').state,'archived');
    assert.equal(restart._status('1/OLD').text,'已归档 20 MB');
    files.set('/library/a.pdf',true);
    await badges.restore();
    assert.equal(status(),'partial');
    assert.equal(badges._status('1/OLD').text,'部分归档 0 B');
    files.delete('/library/a.pdf');
    rows.push({ckey:'OLD',akey:'C',source:'attachments:new.pdf'});
    files.set('/library/new.pdf',true);
    await badges.start(col);
    await badges.finish(col,{shared:0,errors:[],skipped:0}, {restoredOnly:true});
    assert.equal(status(),'partial');
    assert.ok(badges.hasArchive(col));
    await badges.start(col); await badges.finish(col,{shared:2,skipped:0,errors:[]});
    assert.equal(status(),'archived');
    await badges.close(); await restart.close();
});

test('legacy restored-only, mixed or ambiguous prior rollback: count only actual local/cloud/missing paths',async()=>{
    const rows=[
        {ckey:'R',akey:'A',source:'attachments:a.pdf'},
        {ckey:'OLD',akey:'A',source:'attachments:a.pdf'},
        {ckey:'OLD',akey:'B',source:'attachments:b.pdf'},
        {ckey:'OLD',akey:'C',source:'attachments:c.pdf'},
        {ckey:'ROLLBACK',akey:'D',source:'attachments:d.pdf'}];
    const entries=Object.fromEntries(rows.map(r=>['1/'+r.akey,{source:r.source,archived:r.akey!=='A',sha256:r.akey.repeat(64).toLowerCase(),size:123,
        slot:'/base/'+r.akey.toLowerCase()+'.pdf'}]));
    delete entries['1/C'];
    const core={folder:'/profile',displayPath:p=>'/base/'+p.slice(12),state:{entries},_hasMapping:()=>true};
    const b=new BaiduArchiveCollectionBadges({core,formatSize,PathUtils:path,IOUtils:{exists:p=>['/base/a.pdf','/base/d.pdf'].includes(p)},
        Zotero:{Libraries:{userLibraryID:1},Attachments:{LINK_MODE_LINKED_FILE:2,resolveRelativePath:p=>'/base/'+p.slice(12)},
            DB:{queryAsync:async()=>rows}, Notifier:{registerObserver:()=>1,unregisterObserver:()=>{}}}});
    await b.init(); assert.equal(b._status('1/R').state,'restored');
    assert.equal(b._status('1/ROLLBACK'),null);
    assert.equal(b._status('1/OLD').state,'cloud');
    assert.match(b._status('1/OLD').tip,/仅云端 1 条，本机 1 条，状态待确认 1 条/);
    await b.close();
});

test('a parent sums verified cloud-only content once and updates after a child restores',async()=>{
    require('./addon/core.js');
    const hash = letter => letter.repeat(64);
    const entry = (file, sha256, size) => ({
        source:file, slot:file, archived:true, size, sha256, remotePath:'/verified/'+sha256
    });
    const entries = {
        '1/A':entry('/a.pdf',hash('a'),2_000_000_000),
        '1/B':entry('/copy.pdf',hash('a'),2_000_000_000),
        '1/C':entry('/c.pdf',hash('c'),20_000_000),
        '1/D':{...entry('/missing.pdf',hash('d'),1_000_000_000),remotePath:'/unverified'},
        '1/E':{...entry('/local.pdf',hash('e'),2_000_000_000),archived:false},
    };
    const rows = [];
    for (const [key, record] of Object.entries(entries)) {
        for (const ckey of ['CHILD','PARENT']) rows.push({akey:key.slice(2),source:record.source,ckey});
    }
    const present = new Set(['/local.pdf']);
    const core = {folder:'/profile',displayPath:p=>p,state:{entries},backend:{pathForDigest:digest=>'/verified/'+digest},
        _hasMapping:BaiduArchiveCore.prototype._hasMapping};
    const env = {core, formatSize, PathUtils:path, IOUtils:{exists:file=>present.has(file)},
        Zotero:{Libraries:{userLibraryID:1},Attachments:{LINK_MODE_LINKED_FILE:2},DB:{queryAsync:async()=>rows},
            Notifier:{registerObserver:()=>1,unregisterObserver(){}}}};
    const badges = new BaiduArchiveCollectionBadges(env);
    await badges.init();
    badges.completed['1/PARENT'] = {};
    assert.equal(badges._status('1/PARENT').text,'部分归档 2.02 GB');
    assert.equal(badges._status('1/CHILD').text,'含云端附件 2.02 GB');
    for (const key of ['1/A','1/B']) {
        present.add(entries[key].source);
        entries[key].archived=false;
    }
    await badges.restore();
    assert.equal(badges._status('1/PARENT').text,'部分归档 20 MB');
    assert.match(badges._status('1/PARENT').tip,/仅云端的 PDF 共 20 MB/);
    assert.equal(badges._status('1/CHILD').text,'含云端附件 20 MB');
    await badges.close();
});

test('Windows badge counts mapped local-drive cloud size and does no IO on network paths',async()=>{
    require('./addon/core.js');
    const P=require('node:path').win32, base='C:\\Library', digest='a'.repeat(64);
    const source='attachments:pdfs/a.pdf',winSlot=P.join(base,'pdfs','a.pdf');
    const rows=[{ckey:'W',akey:'A',source},{ckey:'W',akey:'B',source:'\\\\other\\share\\x.pdf'}];
    const z={isWin:true,Profile:{dir:'C:\\Profile'},Prefs:{get:()=>base},Libraries:{userLibraryID:1},
        Attachments:{LINK_MODE_LINKED_FILE:2,resolveRelativePath:s=>P.join(base,s.slice(12))},
        DB:{queryAsync:async()=>rows}, Notifier:{registerObserver:()=>1,unregisterObserver(){}}};
    const touched=[];
    const io={exists:p=>{touched.push(p);return false;}};
    const core=new BaiduArchiveCore({Zotero:z,IOUtils:io,PathUtils:{join:P.join},backend:{
        pathForDigest:d=>d,safeWindowsPath:(r,p)=>p===r||p.startsWith(base+'\\')?p:null
    }});
    core.state={entries:{'1/A':{source,slot:winSlot,archived:true,size:2e6,sha256:digest,remotePath:digest}}};
    const badge=new BaiduArchiveCollectionBadges({Zotero:z,core,IOUtils:io,PathUtils:{join:P.join},formatSize});
    await badge.init();
    assert.match(badge._status('1/W').text,/2 MB/);
    assert.ok(touched.includes(winSlot));
    assert.ok(!touched.some(p=>p.startsWith('\\\\')));
    await badge.close();
});

test('latest result keeps each failed PDF with its key and survives restart in the same collection', async () => {
    const col = {libraryID: 1, key: 'MYCOL'};
    const other = {libraryID: 1, key: 'OTHER'};
    const files = new Map();
    const env = {
        core: {folder:'/profile', state:{entries:{}}}, formatSize, PathUtils:path,
        IOUtils:{
            exists:p=>files.has(p), readJSON:p=>structuredClone(files.get(p)),
            writeJSON:(p,v)=>files.set(p,structuredClone(v))
        },
        Zotero:{
            Libraries:{userLibraryID:1}, Attachments:{LINK_MODE_LINKED_FILE:2},
            Items:{getByLibraryAndKeyAsync:async(lib,key)=>{
                assert.equal(lib,1);
                if (key === 'GONE') throw new Error('unavailable');
                return {attachmentFilename:key+'.pdf'};
            }},
            DB:{queryAsync:async()=>[]}, Notifier:{registerObserver:()=>1,unregisterObserver(){}}
        }
    };
    const b = new BaiduArchiveCollectionBadges(env);
    await b.init();
    await b.start(col);
    assert.equal(b.latestResult(col),null);
    const errors = Array.from({length:43}, (_,i)=>({key:'ITEM'+i,message:'远端校验失败'}));
    errors[0].fileName = 'name-at-failure.pdf';
    errors[42] = {key:'GONE',message:'文件已移走'};
    const report = {archived:11,archivedBytes:2e9,bytes:3e9,alreadyArchived:13,shared:5,skipped:2,errors};
    await b.finish(col,report);
    const latest = b.latestResult(col);
    assert.ok(latest.finishedAt > 0);
    assert.deepEqual({...latest,errors:latest.errors.length,finishedAt:0}, {
        finishedAt:0, restoredOnly:false, interrupted:false, archived:11, archivedBytes:2e9,
        alreadyArchived:13, bytes:3e9, shared:5, skipped:2, failed:43, errors:43, fatalMessage:''
    });
    assert.deepEqual(latest.errors[0],{key:'ITEM0',fileName:'name-at-failure.pdf',message:'远端校验失败'});
    assert.deepEqual(latest.errors[19],{key:'ITEM19',fileName:'ITEM19.pdf',message:'远端校验失败'});
    assert.deepEqual(latest.errors[42],{key:'GONE',fileName:'',message:'文件已移走'});
    latest.errors[0].key = 'EDITED-IN-VIEW';
    errors[19].message = 'EDITED-IN-CALLER';
    assert.equal(b.latestResult(col).errors[0].key,'ITEM0');
    assert.equal(b.latestResult(col).errors[19].message,'远端校验失败');
    const reboot = new BaiduArchiveCollectionBadges(env);
    await reboot.init();
    assert.deepEqual(reboot.latestResult(col),b.latestResult(col));
    assert.equal(reboot.latestResult(other),null);
    assert.equal(reboot.latestResult({libraryID:2,key:'MYCOL'}),null);
    await reboot.start(col);
    assert.equal(reboot.latestResult(col).failed,43);
    await reboot.finish(col,{cancelled:true,archived:1,archivedBytes:37,errors:[]},{restoredOnly:true});
    assert.equal(reboot.latestResult(col).interrupted,true);
    assert.equal(reboot.latestResult(col).archived,1);
    assert.equal(reboot.latestResult(col).restoredOnly,true);
    assert.deepEqual(reboot.latestResult(col).errors,[]);
    await reboot.finish(other,null,{error:new Error('附件目录不存在')});
    assert.equal(reboot.latestResult(other).fatalMessage,'附件目录不存在');
    assert.equal(reboot.latestResult(other).failed,0);
    assert.equal(reboot._status('1/OTHER').state,'partial');
    await reboot.start(col);
    await reboot.finish(col,{archived:1});
    assert.equal(reboot.latestResult(col).interrupted,false);
    assert.equal(reboot.latestResult(other).fatalMessage,'附件目录不存在');
    assert.doesNotMatch(JSON.stringify(files.get(b.path)),/ITEM19|name-at-failure/);
    await b.close(); await reboot.close();
});

test('old collection records preserve their known counts without inventing attachment errors', async () => {
    const col = {libraryID:1,key:'TEST'};
    const b = new BaiduArchiveCollectionBadges({Zotero:{},core:{folder:'/profile'},PathUtils:path});
    b.completed['1/TEST']={failed:43, skipped:4, shared:3, knownLocal:[]};
    const old=b.latestResult(col);
    assert.equal(old.legacy,true);
    assert.equal(old.failed,43);
    assert.equal(old.shared,3);
    assert.equal(old.skipped,4);
    assert.equal(old.finishedAt,null);
    assert.equal(old.archived,null);
    assert.deepEqual(old.errors,[]);
    b.completed['1/TEST']={interrupted:true};
    assert.equal(b.latestResult(col).interrupted,true);
    b.running.add('1/TEST');
    assert.equal(b.latestResult(col),null);
    await b.close();
});

test('a classification scan failure still saves the finished operation and its errors', async () => {
    const col={libraryID:1,key:'COL'};
    let saved;
    const b=new BaiduArchiveCollectionBadges({Zotero:{},core:{folder:'/profile'},PathUtils:path,
        IOUtils:{writeJSON:(p,v)=>{ saved=structuredClone(v); }}});
    b._scan=async()=>{ throw new Error('scan temporarily unavailable'); };
    await b.start(col);
    await assert.rejects(b.finish(col,{errors:[{key:'A1',message:'checksum mismatch'}]}), /scan temporarily/);
    assert.equal(b.running.size,0);
    assert.equal(saved.collections['1/COL'].lastResult.errors[0].message,'checksum mismatch');
    await b.close();
});

function retryFixture() {
    const files=new Map();
    const col={key:'COLL0001', libraryID:1};
    const A='KEYAAA01', B='KEYBBB02', C='KEYCCC03', D='KEYDDD04', E='KEYEEE05';
    const rows=[A,B,C,D,E].map(akey=>({ckey:col.key,akey,source:'attachments:'+akey+'.pdf'}));
    const env={core:{folder:'/private-profile',state:{entries:{}},displayPath:src=>'/linked/'+src.slice(12)},
        formatSize,PathUtils:path, IOUtils:{exists:file=>files.has(file),readJSON:file=>structuredClone(files.get(file)),
            writeJSON:(file,value)=>files.set(file,structuredClone(value))},
        Zotero:{Libraries:{userLibraryID:1},Attachments:{LINK_MODE_LINKED_FILE:2},DB:{queryAsync:async()=>rows},
            Notifier:{registerObserver:()=>1,unregisterObserver(){}}}};
    const make=()=>new BaiduArchiveCollectionBadges(env);
    const error=(key,message='service declined')=>({key,fileName:key+'.pdf',message});
    return {files,col,A,B,C,D,E,rows,env,make,error};
}

test('stored 0.2.1 errors become exact retry keys; an empty or damaged explicit set cannot fall back to them',()=>{
    const {make,col,A,B,C,error}=retryFixture(), b=make();
    const old={restoredOnly:true,failed:4,errors:[error(A),error(B),error(A),error('../bad')]};
    const record=b.completed['1/'+col.key]={lastResult:old};
    assert.deepEqual(b.retryableFailures(col),{keys:[A,B],restoredOnly:true});
    b.retryableFailures(col).keys.push(C);
    assert.deepEqual(b.retryableFailures(col).keys,[A,B]);
    assert.equal(b.retryableFailures({...col,libraryID:2}),null);
    assert.equal(b.retryableFailures({...col,deleted:true}),null);
    record.lastResult.restoredOnly='false';
    assert.equal(b.retryableFailures(col),null);
    record.lastResult.restoredOnly=true;
    for(const invalid of [null,{},[],[{key:A,restoredOnly:'false'}], [{key:'../a.pdf',restoredOnly:false}]]) {
        record.pendingFailures=invalid;
        assert.equal(b.retryableFailures(col),null);
    }
});

test('targeted retries preserve skipped, untouched and interrupted keys, discard only proven resolutions, and refresh errors',async()=>{
    const {make,col,A,B,C,D,E,error}=retryFixture();
    const b=make(); await b.init();
    await b.finish(col,{errors:[A,B,C,D].map(k=>error(k))},{restoredOnly:true});
    const selected=b.retryableFailures(col);
    assert.deepEqual(selected,{keys:[A,B,C,D],restoredOnly:true});
    await b.start(col);
    await b.finish(col,{archived:1,skipped:1,needsAuthorization:true,errors:[error(C,'login required')],
        resolvedKeys:[A,E]}, {retryKeys:selected.keys,restoredOnly:true});
    assert.deepEqual(b.retryableFailures(col),{keys:[B,C,D],restoredOnly:true});
    assert.equal(b.latestResult(col).failed,1);
    assert.deepEqual(b.latestResult(col).remainingFailures.map(row=>row.key),[B,D]);
    b.latestResult(col).remainingFailures[0].key='INVALID0';
    const restarted=make(); await restarted.init();
    assert.deepEqual(restarted.retryableFailures(col),{keys:[B,C,D],restoredOnly:true});
    // Some keys may be outside an older queued snapshot. Out-of-scope evidence
    // or errors for unrelated keys cannot discard or add queued work.
    await restarted.finish(col,{resolvedKeys:[B,D],errors:[error(C,'new reason'),error(E)]},{retryKeys:[B,C],restoredOnly:true});
    assert.deepEqual(restarted.retryableFailures(col).keys,[C,D]);
    await restarted.finish(col,null,{retryKeys:[C,D],restoredOnly:true,error:Error('cannot check collection')});
    assert.equal(restarted.latestResult(col).fatalMessage,'cannot check collection');
    assert.deepEqual(restarted.latestResult(col).remainingFailures.map(e=>[e.key,e.message]),[[C,'new reason'],[D,'service declined']]);
    await restarted.finish(col,{cancelled:true,errors:[]},{retryKeys:[C,D],restoredOnly:true});
    assert.deepEqual(restarted.retryableFailures(col).keys,[C,D]);
    // Core can prove a file archived/already archived or that it left the subtree.
    await restarted.finish(col,{resolvedKeys:[C,D],errors:[error(C,'failed before removal')]},{retryKeys:[C,D],restoredOnly:true});
    assert.equal(restarted.latestResult(col).errors[0].message,'failed before removal');
    assert.equal(restarted.retryableFailures(col),null);
    const final=make(); await final.init(); assert.equal(final.retryableFailures(col),null);
    await b.close(); await restarted.close(); await final.close();
});

test('full and restored-only failures retain separate selection scopes and background discoveries never enter the retry set',async()=>{
    const {make,col,A,B,C,D,error}=retryFixture();
    const b=make(); await b.init();
    await b.finish(col,{errors:[error(A),error(B)]},{restoredOnly:false});
    await b.finish(col,{errors:[error(B),error(C)]},{restoredOnly:true});
    assert.deepEqual(b.retryableFailures(col),{keys:[B,C],restoredOnly:true});
    assert.deepEqual(b.retryableFailures(col,false),{keys:[A,B],restoredOnly:false});
    assert.equal(b.retryableFailures(col,'false'),null);
    await b.finish(col,{errors:[],resolvedKeys:[B,C]},{restoredOnly:true,retryKeys:[B,C]});
    assert.deepEqual(b.retryableFailures(col),{keys:[A],restoredOnly:false});
    await b.finish(col,{errors:[error(D)],resolvedKeys:[A]},{restoredOnly:false});
    assert.deepEqual(b.retryableFailures(col),{keys:[D],restoredOnly:false});
    assert.ok(!b.completed['1/'+col.key].knownLocal?.length);
    await b.close();
});

test('recover an exact evidenced legacy result once, retain the historical list, omit departed members, and preserve the old record on write failure',async()=>{
    const {make,col,A,B,C,D,rows,error,env}=retryFixture();
    const b=make(); await b.init();
    const key='1/'+col.key;
    const old=b.completed[key]={failed:3,shared:5,skipped:2,interrupted:false,knownLocal:['keep']};
    const receipt={libraryID:1,collectionKey:col.key,failed:3,shared:5,skipped:2,restoredOnly:false,
        finishedAt:Date.now()-1000,errors:[A,B,C].map(k=>error(k))};
    assert.equal(b.retryableFailures(col),null);
    for(const patch of [{libraryID:2},{collectionKey:'OTHER001'},{shared:88},{skipped:0},{failed:2},
        {restoredOnly:undefined},{finishedAt:Date.now()+100_000},{errors:[error(A),error(A),error(C)]},
        {errors:[error(A),error('../fake'),error(C)]},{errors:[error(A),error(B)]}]) {
        await assert.rejects(b.recoverLegacyFailures(col,{...receipt,...patch}),/不符/);
        assert.equal(b.completed[key],old);
    }
    b.setWaiting([col]); await assert.rejects(b.recoverLegacyFailures(col,receipt),/等待/); b.setWaiting([]);
    rows.splice(rows.findIndex(row=>row.akey===B),1);
    const save=env.IOUtils.writeJSON;
    env.IOUtils.writeJSON=()=>{throw Error('disk unavailable');};
    await assert.rejects(b.recoverLegacyFailures(col,receipt),/disk unavailable/);
    assert.equal(b.completed[key],old);
    env.IOUtils.writeJSON=save;
    assert.deepEqual(await b.recoverLegacyFailures(col,receipt),{keys:[A,C],restoredOnly:false});
    assert.deepEqual(b.latestResult(col).errors.map(a=>a.key),[A,B,C]);
    assert.deepEqual(b.completed[key].knownLocal,['keep']);
    assert.equal(b.retryableFailures(col).keys.includes(D),false);
    await assert.rejects(b.recoverLegacyFailures(col,receipt),/不符/);
    const reboot=make(); await reboot.init();
    assert.deepEqual(reboot.retryableFailures(col),{keys:[A,C],restoredOnly:false});
    await b.close(); await reboot.close();
});

test('malformed historical details keep the view readable without granting a retry',()=>{
    const {make,col,A}=retryFixture(), b=make();
    b.completed['1/'+col.key]={failed:3,lastResult:{errors:'partial JSON',restoredOnly:true,
        remainingFailures:[{key:A,message:'stale'}]}};
    assert.deepEqual(b.latestResult(col).errors,[]);
    assert.equal(b.latestResult(col).remainingFailures,undefined);
    assert.equal(b.retryableFailures(col),null);
    b.completed['1/'+col.key].lastResult='bad';
    assert.equal(b.latestResult(col).legacy,true);
    assert.equal(b.retryableFailures(col),null);
});

test('collection details distinguish the current retry, earlier unresolved failures and a subsequent fatal run',async()=>{
    require('./addon/progress.js');
    class Element {
        constructor(tag) { this.tag=tag; this.children=[]; this.style={}; }
        append(...nodes){ this.children.push(...nodes); }
        appendChild(node){ this.append(node); }
        replaceChildren(...nodes){ this.children=nodes; }
        addEventListener(){} setAttribute(){} showModal(){this.isConnected=true;}
        text(){ return [this.textContent,...this.children.map(node=>node.text())].filter(Boolean).join(' '); }
    }
    const makeDoc=()=>({documentElement:new Element('html'),getElementById:()=>null,
        createElementNS:(_ns,tag)=>new Element(tag),createDocumentFragment:()=>new Element('fragment')});
    const {make,col,A,B,C,error}=retryFixture(), b=make();
    await b.init();
    await b.finish(col,{errors:[error(A,'old A'),error(B,'old B'),error(C,'old C')]},{restoredOnly:true});
    const core={collectionDetails:async()=>({files:[]})};
    async function viewText() {
        const doc=makeDoc(); await showBaiduArchiveDetails({document:doc},core,col,b);
        return doc.documentElement.text();
    }
    assert.match(await viewText(),/最近一次再次归档.+查看失败原因（3）/);
    await b.finish(col,{errors:[error(B,'<b>current failure</b>')],resolvedKeys:[C]},
        {retryKeys:[A,B,C],restoredOnly:true});
    assert.equal(b.latestResult(col).retryOnly,true);
    let text=await viewText();
    assert.match(text,/最近一次重试 · 已取回附件/);
    assert.match(text,/本次重试失败（1）.+KEYBBB02.+<b>current failure<\/b>/);
    assert.match(text,/仍待重试 · 先前的失败原因（1）.+KEYAAA01.+old A/);
    assert.doesNotMatch(text,/old B|old C|KEYCCC03/);
    await b.finish(col,null,{retryKeys:[A,B],restoredOnly:true,error:Error('停止读取')});
    text=await viewText();
    assert.match(text,/最近一次重试 · 已取回附件（已中断）/);
    assert.match(text,/停止读取.+仍待重试 · 先前的失败原因（2）/);
    assert.doesNotMatch(text,/本次重试失败/);
    await b.close();
});
