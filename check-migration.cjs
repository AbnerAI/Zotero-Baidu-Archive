const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
require('./addon/migration.js');

const digest = input => createHash('sha256').update(input).digest('hex');
const parent = 'PARENT01';
const key = 'FILE0001';
function fixture() {
    const files = new Map(), items = new Map(), source = 'attachments:old/paper.pdf';
    const dest = '/new/base/old/paper.pdf';
    const item = {key,parentKey:parent, attachmentPath:source, saveTx:async()=>{}};
    items.set(key,item);
    const state = {entries:{},permissions:{}};
    const root = '/new/base';
    const core = {state,paths:require('node:path').posix,
        Z:{Users:{getCurrentUserID:()=>17,getLocalUserKey:()=>'same-db'},Libraries:{userLibraryID:1},
            Items:{getByLibraryAndKeyAsync:async(_,k)=>items.get(k)}},
        io:{exists:async p=>p===root || files.has(p)},
        backend:{sha256:async p=>digest(files.get(p)),stat:async p=>({size:files.get(p).length}),
            pathForDigest:s=>'ZoteroArchive/v1/'+s.slice(0,2)+'/'+s+'.pdf'},
        _base:async()=>root, _one:fn=>fn(), _ref:i=>'1/'+i.key, _source:i=>i.attachmentPath===source?dest:i.attachmentPath,
        _pdf:i=>!!i, nativeAbsolute:p=>p.startsWith('/'), _safePath:async p=>p===dest?dest:null, validRelativePDF:s=>s==='old/paper.pdf',
        safeDestination:async s=>s==='old/paper.pdf'?dest:null, _hasMapping:r=>!!r?.sha256, _save:async()=>{}};
    const migration = new BaiduArchiveMigration(core);
    migration.textDigest=async s=>digest(s);
    migration.device=()=>'destination';
    const row={key,parent,relative:'old/paper.pdf',local:false,cloud:{sha256:digest('A'),size:1,archived:true,wasArchived:true}};
    const data={device:'source',created:new Date().toISOString(),entries:[row]};
    migration.candidates=async()=>[{file:'index.json',data}];
    return {migration,row,files,state,dest,item,data,core};
}
test('a copied index restores only-cloud state without fetching or creating a PDF',async()=>{
    const f=fixture();
    const result=await f.migration.restore();
    assert.equal(result.cloud,1); assert.equal(f.files.size,0);
    assert.equal(f.state.entries['1/'+key].archived,true);
    assert.equal(f.state.entries['1/'+key].slot,f.dest);
    assert.equal(f.item.attachmentPath,'attachments:old/paper.pdf');
});
test('recovering a local copy retains the original attachment and its rearchive history',async()=>{
    const f=fixture(); f.row.local=true;f.row.cloud.archived=false;f.row.localHash=digest('A');
    f.files.set(f.dest,'A'); f.state.permissions['1/'+key]={path:'/old'};
    assert.equal((await f.migration.restore()).local,1);
    assert.equal((await f.migration.restore()).local,1);
    assert.equal(f.state.entries['1/'+key].archived,false);
    assert.equal(f.state.entries['1/'+key].wasArchived,true);
    assert.deepEqual(f.state.permissions,{});
});
test('a different same-name PDF is preserved and the cloud identity remains reserved',async()=>{
    const f=fixture(); f.files.set(f.dest,'B');
    assert.equal((await f.migration.restore()).conflicts,1);
    assert.equal(f.files.get(f.dest),'B');assert.equal(f.state.entries['1/'+key].sha256,digest('A'));
    assert.equal(f.state.entries['1/'+key].archived,true);
});
test('a missing unbacked or newer local revision cannot be silently replaced by older cloud bytes',async()=>{
    for (const hash of [undefined,digest('B')]){
        const f=fixture();f.row.local=true;f.row.localHash=hash;f.row.cloud.archived=false;
        assert.equal((await f.migration.restore()).missing,1);
        assert.equal(f.state.entries['1/'+key],undefined);
    }
    const f=fixture();delete f.row.cloud;f.row.local=true;
    assert.equal((await f.migration.restore()).missing,1);
});
test('never mixes accounts, parents or same-title items, and checks the whole index before changing anything',async()=>{
    const f=fixture();
    assert.equal(f.migration.sameOwner({user:'18',local:'same-db'}),false);
    assert.equal(f.migration.sameOwner({user:'17',local:'other'}),true);
    f.item.parentKey='PARENT02';
    assert.equal((await f.migration.restore()).unmatched,1);
    f.data.entries.push({...f.row,key:'FILE0002',relative:'../escape.pdf'});
    await assert.rejects(f.migration.restore(),/清单/);
    assert.deepEqual(f.state.entries,{});
});
test('a verified current link can be rebound to a copied absolute path without replacing the item',async()=>{
    const f=fixture();f.item.attachmentPath='C:\\Old\\paper.pdf';f.row.sourceHash=digest(f.item.attachmentPath);
    f.files.set(f.dest,'A'); delete f.row.cloud; f.row.local=true; f.row.localHash=digest('A');
    assert.equal((await f.migration.restore()).local,1);assert.equal(f.item.key,key);
    assert.equal(f.item.attachmentPath,f.dest);assert.deepEqual(f.state.entries,{});
});
test('a newer mapping survives an older snapshot and failed persistence can be retried',async()=>{
    const f=fixture(), ref='1/'+key, old={sha256:digest('new revision')};
    f.state.entries[ref]=old;
    assert.equal((await f.migration.restore()).conflicts,1);assert.equal(f.state.entries[ref],old);
    delete f.state.entries[ref]; f.core._save=async()=>{throw Error('disk unavailable');};
    await assert.rejects(f.migration.restore(),/disk unavailable/);
    assert.deepEqual(f.state.entries,{});
});
