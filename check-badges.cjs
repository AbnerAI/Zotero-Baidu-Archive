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
