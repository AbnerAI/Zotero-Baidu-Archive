const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const sync = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
require('./addon/core.js');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function fixture() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zot-baidu-core-'));
    const base = path.join(dir, 'base');
    const profile = path.join(dir, 'profile');
    await fs.mkdir(base); await fs.mkdir(profile);
    const rows = [], assignments = [], items = new Map(), remote = new Map(), readers = [];
    const changes = new Set();
    const paths = {join:path.join, parent:path.dirname, filename:path.basename};
    const io = {
        exists: p=>Promise.resolve(sync.existsSync(p)), makeDirectory:p=>fs.mkdir(p,{recursive:true}),
        getChildren: async p=>(await fs.readdir(p)).map(name=>path.join(p,name)),
        readJSON:async p=>JSON.parse(await fs.readFile(p)), writeJSON:async(p,v)=>fs.writeFile(p, JSON.stringify(v)),
        copy:(x,y)=>fs.copyFile(x,y,sync.constants.COPYFILE_EXCL), move:async(x,y)=>{if(sync.existsSync(y))throw Error('existing destination'); await fs.rename(x,y)},
        remove: async(p, opts={})=>fs.rm(p,{force:!!opts.ignoreAbsent})
    };
    const backend = {
        stat: async(p)=>sync.existsSync(p)?fs.stat(p):null,
        fileIdentity: async(p)=>{const s=await fs.stat(p);return{nlink:s.nlink,key:s.dev+':'+s.ino, size:s.size,allocatedBytes:s.blocks*512}},
        sha256: async(p)=>digest(await fs.readFile(p)),canonicalPath:p=>sync.realpathSync(p),
        freeSpace:p=>sync.statfsSync(p).bfree*sync.statfsSync(p).bsize,
        isOpen:async()=>false,
        download:async(k,d)=>{const buf=remote.get(k);if(!buf)throw Error('cloud unavailable');await fs.writeFile(d,buf,{flag:'wx'})},
        pathForDigest:hash=>'ZoteroArchive/v1/'+hash.slice(0,2)+'/'+hash+'.pdf',
        upload:async(src,key)=>{remote.set(key,await fs.readFile(src));return key}
    };
    const tree = [{collectionID:1,key:'A',parentCollectionID:null,trashed:0},{collectionID:2,key:'A1',parentCollectionID:1,trashed:0},
      {collectionID:3,key:'B',parentCollectionID:null,trashed:0},{collectionID:4,key:'C',parentCollectionID:null,trashed:0}];
    const Z={Profile:{dir:profile},Utilities:{randomString:n=>crypto.randomBytes(n).toString('hex').slice(0,n)},Notifier:{
        registerObserver:observer=>{changes.add(observer);return observer},unregisterObserver:observer=>changes.delete(observer)
    }, Libraries:{userLibraryID:1},Attachments:{LINK_MODE_LINKED_FILE:2},Prefs:{get:()=>base},
    File:{pathToFile:p=>({exists:()=>sync.existsSync(p),isSymlink:()=>sync.lstatSync(p).isSymbolicLink()})},
    DB:{queryAsync:async sql=>sql.includes('FROM collections c')?tree:sql.includes('FROM collectionItems ci')?assignments:rows,
        valueQueryAsync:async()=>assignments.length,executeTransaction:async(fn)=>fn()},
    Reader:{_readers:readers}, Items:{getAsync:async ids=>Array.isArray(ids)?ids.map(id=>items.get(id)):items.get(ids),
        getByLibraryAndKeyAsync:async (lib,key)=>[...items.values()].find(item=>item.libraryID===lib && item.key===key)}};
    async function item(id,name,collections,owner=id,trashed=0) {
        const src=path.join(base,name);
        if(!sync.existsSync(src)) await fs.writeFile(src,Buffer.from('%PDF '+name));
        const it={id, key:'KEY'+id,libraryID:1, attachmentLinkMode:2,attachmentPath:'attachments:'+name,
            getFilePath:()=>src,isAttachment:()=>true,deleted:!!trashed};
        rows.push({itemID:id,owner,trashed}); items.set(id,it);
        for(const c of collections)assignments.push({itemID:owner,collectionID:c});
        return it;
    }
    const env={Zotero:Z,IOUtils:io,PathUtils:paths,backend};
    return {dir,base,profile,item,core:new BaiduArchiveCore(env),env,backend,remote,readers,changes,assignments,
        col:{id:1,libraryID:1,deleted:false},cleanup:()=>fs.rm(dir,{recursive:true,force:true})};
}

test('shared, duplicate, unfiled alias, open and outside-base files survive; nested exclusive restores from durable record',async t=>{
    const x=await fixture();t.after(x.cleanup);
    const a=await x.item(10,'a.pdf',[2],100);
    await x.item(11,'same.pdf',[1,3]);
    await x.item(12,'aliases.pdf',[1],120); await x.item(13,'aliases.pdf',[],130);
    const o=await x.item(14,'open.pdf',[1]);x.readers.push({itemID:o.id});
    const c=await x.item(15,'outside.pdf',[1]);
    const outside=path.join(x.dir,'not-managed.pdf');await fs.writeFile(outside,'important');c.getFilePath=()=>outside;
    const report=await x.core.archiveCollection(x.col);
    assert.deepEqual(report.errors,[]);assert.equal(report.archived,1);assert.equal(report.shared,2);assert.equal(report.skipped,2);
    assert.ok(!sync.existsSync(a.getFilePath()));assert.ok(sync.existsSync(outside));
    const reopened = new BaiduArchiveCore(x.env);
    assert.ok(await reopened.ensureLocal(a));assert.equal(await fs.readFile(a.getFilePath(),'utf8'),'%PDF a.pdf');
    assert.equal(await reopened.ensureLocal(a),false);
});
test('corrupt cloud or external file locks cannot evict latest PDF',async t=>{
    const x=await fixture();t.after(x.cleanup);const a=await x.item(10,'a.pdf',[1]);
    const b=await x.core.backupItem(a);x.remote.set(b.remotePath,Buffer.from('broken'));
    let report=await x.core.archiveCollection(x.col);
    assert.equal(report.archived,0);assert.equal(report.errors.length,1);assert.ok(sync.existsSync(a.getFilePath()));
    x.backend.isOpen=async()=>true;
    report=await x.core.archiveCollection(x.col);assert.equal(report.skipped,1);assert.ok(sync.existsSync(a.getFilePath()));
});
test('a membership change during verification protects the PDF',async t=>{
    const x=await fixture();t.after(x.cleanup);const a=await x.item(10,'a.pdf',[1]);
    const download=x.backend.download;
    x.backend.download=async(...args)=>{await download(...args);x.assignments.push({itemID:a.id,collectionID:3});for(const obs of x.changes)obs.notify()};
    const report=await x.core.archiveCollection(x.col);
    assert.equal(report.shared,1);assert.equal(report.archived,0);assert.ok(sync.existsSync(a.getFilePath()));
});
test('failed unlink rolls back the quarantine without losing the local original',async t=>{
    const x=await fixture();t.after(x.cleanup);const a=await x.item(10,'a.pdf',[1]);
    const rm=x.env.IOUtils.remove;
    x.env.IOUtils.remove=async(p,...args)=>{if(path.basename(p).includes('-hold-'))throw Error('injected failure');return rm(p,...args)};
    assert.equal((await x.core.archiveCollection(x.col)).errors.length,1);
    assert.equal(await fs.readFile(a.getFilePath(),'utf8'),'%PDF a.pdf');
});
test('known remote version rechecks the cloud without re-downloading verified bytes',async t=>{
    const x=await fixture();t.after(x.cleanup); const a=await x.item(10,'a.pdf',[1]);
    let fingerprint='ibcdef0123456789abcdef0123456789', list=0, downloads=0;
    const download=x.backend.download;
    x.backend.download=(...args)=>{downloads++;return download(...args)};
    x.backend.cloudIdentity=async k=>{list++;return {id:'123',size:x.remote.get(k).length,
        md5:fingerprint,ctime:'first',mtime:'v1'}};
    await x.core.backupItem(a);
    assert.equal(downloads,1);assert.equal(list,2);
    const r=await x.core.archiveCollection(x.col);
    assert.deepEqual(r.errors,[]);assert.equal(r.fastVerified,1);assert.equal(r.fullVerified,0);
    assert.equal(downloads,1);assert.equal(list,3);
    await x.core.ensureLocal(a);
    assert.equal(downloads,2);
    // Cloud version changed but content survived. Full verification establishes
    // a fresh identity; subsequent archives can again use a metadata check.
    fingerprint='Ibcdef0123456789abcdef0123456789';const after=await x.core.archiveCollection(x.col);
    assert.equal(after.fullVerified,1);assert.equal(after.fastVerified,0);assert.equal(downloads,3);
    await x.core.ensureLocal(a);
    assert.equal((await x.core.archiveCollection(x.col)).fastVerified,1);assert.equal(downloads,4);
});
test('missing version metadata cannot authorize deletion of a corrupted cloud copy; unstable identity keeps original',async t=>{
    const x=await fixture();t.after(x.cleanup);const a=await x.item(10,'a.pdf',[1]);
    const template={id:'123',size:(await fs.stat(a.getFilePath())).size,md5:'abcdef0123456789abcdef0123456789',ctime:'first',mtime:'v1'};
    x.backend.cloudIdentity=async()=>({...template});
    const b=await x.core.backupItem(a);
    let calls=0;x.backend.cloudIdentity=async()=>({...template,mtime:'new-'+(++calls)});
    let r=await x.core.archiveCollection(x.col);
    assert.equal(r.archived,0);assert.equal(r.errors.length,1); assert.ok(sync.existsSync(a.getFilePath()));
    x.remote.set(b.remotePath,Buffer.from('broken'));
    x.backend.cloudIdentity=async()=>null;
    r=await x.core.archiveCollection(x.col);assert.equal(r.archived,0);assert.equal(r.errors.length,1);
    assert.equal(await fs.readFile(a.getFilePath(),'utf8'),'%PDF a.pdf');
});
test('malformed optional cloud identity falls back to complete bytes on each release',async t=>{
    const x=await fixture();t.after(x.cleanup);const a=await x.item(10,'a.pdf',[1]);
    x.backend.cloudIdentity=async()=>({id:'123',md5:'unrecognized format',size:7,ctime:'first',mtime:'v1'});
    assert.equal((await x.core.backupItem(a)).verification,'full');
    const r=await x.core.archiveCollection(x.col);
    assert.equal(r.archived,1);assert.equal(r.fullVerified,1);assert.equal(r.fastVerified,0);
});
test('sequential explicit archive of A and B, persistent permissions, later-opened and new files keep local protection',async t=>{
    const x=await fixture();t.after(x.cleanup);const a=await x.item(10,'shared.pdf',[2,3],200);
    assert.equal((await x.core.archiveCollection(x.col)).shared,1);
    assert.ok(sync.existsSync(a.getFilePath()));
    await x.core.close();
    const core=new BaiduArchiveCore(x.env), b={...x.col,id:3};
    const fresh=await x.item(11,'new.pdf',[1,3],201);
    const second=await core.archiveCollection(b);
    assert.equal(second.archived,1);assert.equal(second.shared,1);assert.deepEqual(second.errors,[]);
    assert.equal(sync.existsSync(a.getFilePath()),false);assert.ok(sync.existsSync(fresh.getFilePath()));
    assert.equal(await core.ensureLocal(a),true);
    const afterRestore=await core.archiveCollection(b);
    assert.equal(afterRestore.archived,0);assert.ok(sync.existsSync(a.getFilePath()));
});
test('adding a new active C or changing file contents invalidates immediate release',async t=>{
    const x=await fixture();t.after(x.cleanup);const a=await x.item(10,'one.pdf',[1,3],200);
    const modified=await x.item(11,'modified.pdf',[1,3],201);
    assert.equal((await x.core.archiveCollection(x.col)).shared,2);
    x.assignments.push({itemID:200,collectionID:4}); for(const ob of x.changes)ob.notify('add','collection-item',['4-200']);
    await fs.writeFile(modified.getFilePath(),'new local revision');
    const b={...x.col,id:3},c={...x.col,id:4};
    assert.equal((await x.core.archiveCollection(b)).shared,2);
    assert.ok(sync.existsSync(a.getFilePath())); assert.ok(sync.existsSync(modified.getFilePath()));
    assert.equal((await x.core.archiveCollection(c)).archived,1);
    assert.equal(sync.existsSync(a.getFilePath()),false);assert.ok(sync.existsSync(modified.getFilePath()));
    assert.equal((await x.core.archiveCollection(x.col)).archived,1);
});
test('removing and re-adding a previously approved membership revokes its grant',async t=>{
    const x=await fixture();t.after(x.cleanup);const a=await x.item(10,'readd.pdf',[1,3],200);
    assert.equal((await x.core.archiveCollection(x.col)).shared,1);
    x.assignments.splice(x.assignments.findIndex(r=>r.itemID===200 && r.collectionID===1),1);
    for(const ob of x.changes)ob.notify('remove','collection-item',['1-200']);
    x.assignments.push({itemID:200,collectionID:1});
    for(const ob of x.changes)ob.notify('add','collection-item',['1-200']);
    assert.equal((await x.core.archiveCollection({...x.col,id:3})).shared,1);
    assert.ok(sync.existsSync(a.getFilePath()));
});

test('archive and restore observers see actual bytes and outcomes; failing observers cannot affect files', async t => {
    const x = await fixture(); t.after(x.cleanup);
    const a = await x.item(10, 'first.pdf', [1]);
    await x.item(11, 'shared.pdf', [1, 3]);
    const open = await x.item(12, 'open.pdf', [1]); x.readers.push({itemID:open.id});
    const broken = await x.item(13, 'cannot-upload.pdf', [1]);
    const originalSize = (await fs.stat(a.getFilePath())).size;
    const upload = x.backend.upload, download = x.backend.download;
    x.backend.upload = async (source, key, progress) => {
        if ((await fs.readFile(source, 'utf8')).includes('cannot-upload')) throw Error('network failed');
        progress({bytes:3});
        return upload(source, key);
    };
    x.backend.download = async (key, dest, progress) => {
        progress({bytes:4, total:originalSize});
        return download(key, dest);
    };
    const events = [];
    const completed = x.core.archiveCollection(x.col, event => {
        events.push(event);
        if (event.stage === 'upload') throw Error('closed progress window');
        if (event.stage === 'verify') return Promise.reject(Error('closed asynchronous window'));
    });
    assert.deepEqual(events.map(v=>v.stage), ['queued']);
    const result = await completed;
    assert.deepEqual(events.filter(v=>v.index===1).map(v=>v.stage).slice(0,3), ['check','hash','upload']);
    for (const [stage, bytes] of [['upload',3], ['verify',4]]) {
        const tick = events.find(v=>v.stage===stage && v.bytes===bytes);
        assert.equal(tick.fileName,'first.pdf'); assert.equal(tick.totalBytes,originalSize);
        assert.equal(tick.completed,0); assert.equal(tick.releasedBytes,0); assert.equal(tick.archivedBytes,0); assert.equal(tick.total,4);
    }
    assert.ok(events.some(v=>v.stage==='release' && v.fileName==='first.pdf'));
    const end = events.at(-1);
    assert.equal(end.stage,'done'); assert.equal(end.completed,4); assert.equal(end.archived,1);
    assert.equal(end.shared,1); assert.equal(end.skipped,1); assert.equal(end.failed,1);
    assert.ok(end.releasedBytes > 0); assert.equal(end.releasedBytes,result.bytes);
    assert.equal(end.archivedBytes,originalSize); assert.equal(result.archivedBytes,originalSize);
    assert.ok(sync.existsSync(broken.getFilePath()));
    const restored = [];
    assert.ok(await x.core.ensureLocal(a, event=>restored.push(event)));
    assert.ok(restored.some(v=>v.stage==='restore' && v.bytes===4 && v.fileName==='first.pdf'));
    assert.deepEqual(restored.slice(-3).map(v=>v.stage), ['hash','publish','done']);
    assert.equal(restored.at(-1).completed,1);
    let ordinaryUpdates = 0;
    assert.equal(await x.core.ensureLocal(a, ()=>ordinaryUpdates++), false);
    assert.equal(ordinaryUpdates,0);
});

test('archive volume counts verified content once across references and paths and resets for each run', async t => {
    const x = await fixture(); t.after(x.cleanup);
    const a = await x.item(20,'a.pdf',[1]);
    await x.item(21,'a.pdf',[1]);
    const b = await x.item(22,'b.pdf',[1]);
    await fs.copyFile(a.getFilePath(), b.getFilePath());
    const size = (await fs.stat(a.getFilePath())).size;
    const report = await x.core.archiveCollection(x.col);
    assert.equal(report.archived,2);
    assert.equal(report.archivedBytes,size);
    const repeated = await x.core.archiveCollection(x.col);
    assert.equal(repeated.alreadyArchived,2);
    assert.equal(repeated.archivedBytes,0);
});

test('restored-only release survives restart and updated backups, without selecting new local papers', async t => {
    const x = await fixture(); t.after(x.cleanup);
    const edited = await x.item(20,'edited.pdf',[1]);
    const steady = await x.item(21,'steady.pdf',[1]);
    const cloud = await x.item(22,'still-cloud.pdf',[1]);
    let uploads = 0;
    const upload = x.backend.upload;
    x.backend.upload = (...args) => { uploads++; return upload(...args); };
    x.backend.cloudIdentity = async key => ({id:'123', size:x.remote.get(key).length,
        md5:'abcdef0123456789abcdef0123456789', ctime:'first',mtime:'first'});
    assert.equal((await x.core.archiveCollection(x.col)).archived,3);
    const again = await x.core.archiveCollection(x.col);
    assert.equal(again.archived,0); assert.equal(again.alreadyArchived,3); assert.equal(again.skipped,0);
    assert.equal(await x.core.ensureLocal(edited),true); assert.equal(await x.core.ensureLocal(steady),true);
    // Simulate a v0.1.0 restored entry with its eviction slot but no explicit history bit.
    delete x.core.state.entries['1/'+steady.key].wasArchived;
    await x.core._save(); await x.core.close();
    const core = new BaiduArchiveCore(x.env);
    const revised = 'user edited this restored PDF'; await fs.writeFile(edited.getFilePath(),revised);
    await core.backupItem(edited);
    const fresh=await x.item(23,'new.pdf',[1]); await core.backupItem(fresh);
    assert.equal(uploads,5);
    const view = await core.collectionDetails(x.col);
    assert.deepEqual(Object.fromEntries(view.files.map(f=>[f.fileName,f.status])), {
        'edited.pdf':'restored','steady.pdf':'restored','still-cloud.pdf':'cloud','new.pdf':'local'});
    const updates=[];
    const report=await core.archiveCollection(x.col, s=>updates.push(s), {restoredOnly:true});
    assert.equal(report.archived,2); assert.equal(report.fastVerified,2); assert.equal(report.skipped,0);
    assert.equal(updates.at(-1).total,2); assert.equal(updates.at(-1).completed,2);
    assert.equal(uploads,5); assert.equal(sync.existsSync(cloud.getFilePath()),false);
    assert.equal(sync.existsSync(fresh.getFilePath()),true);
    assert.equal(await core.ensureLocal(edited),true); assert.equal(await fs.readFile(edited.getFilePath(),'utf8'),revised);
    await fs.writeFile(edited.getFilePath(),'edited immediately before explicit re-archive');
    const next=await core.archiveCollection(x.col, undefined, {restoredOnly:true});
    assert.equal(next.archived,1); assert.equal(next.fullVerified,1); assert.equal(uploads,6);
    assert.equal(await core.ensureLocal(edited),true);
    assert.equal(await fs.readFile(edited.getFilePath(),'utf8'),'edited immediately before explicit re-archive');
});

test('restored-only protects newly shared paths and unknown missing files; details do not hash or fetch', async t => {
    const x = await fixture(); t.after(x.cleanup);
    const shared=await x.item(31,'shared.pdf',[1],100); const alias=await x.item(32,'alias.pdf',[1],200);
    await x.core.archiveCollection(x.col); await x.core.ensureLocal(shared); await x.core.ensureLocal(alias);
    x.assignments.push({itemID:100,collectionID:3});
    await x.item(33,'alias.pdf',[1],300);
    const missing=await x.item(34,'missing.pdf',[1]); await fs.rm(missing.getFilePath());
    const normal=await x.item(35,'new-active.pdf',[1,3]);
    const outside=await x.item(36,'outside.pdf',[1]); outside.getFilePath=()=>path.join(x.dir,'outside.pdf');
    const savedHash=x.backend.sha256, savedUpload=x.backend.upload, savedDownload=x.backend.download;
    let unexpected=0;
    x.backend.sha256=x.backend.upload=x.backend.download=()=>{unexpected++;throw Error('unexpected access');};
    const files=(await x.core.collectionDetails(x.col)).files;
    assert.equal(unexpected,0);
    assert.deepEqual(files.find(f=>f.fileName==='shared.pdf'),{fileName:'shared.pdf',status:'restored',shared:true});
    assert.equal(files.find(f=>f.fileName==='missing.pdf').status,'missing');
    assert.equal(files.find(f=>f.fileName==='new-active.pdf').status,'shared');
    assert.equal(files.find(f=>f.fileName==='outside.pdf').status,'outside');
    Object.assign(x.backend,{sha256:savedHash, upload:savedUpload, download:savedDownload});
    const selective=await x.core.archiveCollection(x.col, undefined, {restoredOnly:true});
    assert.equal(selective.archived,0); assert.equal(selective.shared,2); assert.equal(selective.skipped,0);
    assert.ok(sync.existsSync(alias.getFilePath())); assert.ok(sync.existsSync(shared.getFilePath()));
    assert.ok(sync.existsSync(normal.getFilePath()));
    const complete=await x.core.archiveCollection(x.col);
    assert.equal(complete.skipped,2); assert.equal(complete.alreadyArchived,0);
});

test('rolled-back first release cannot grant restored-only eligibility', async t => {
    const x=await fixture(); t.after(x.cleanup); const a=await x.item(40,'never-evicted.pdf',[1]);
    const remove=x.env.IOUtils.remove;
    x.env.IOUtils.remove=async (p,...args)=>{if(path.basename(p).includes('-hold-'))throw Error('in use');return remove(p,...args);};
    assert.equal((await x.core.archiveCollection(x.col)).errors.length,1);
    x.env.IOUtils.remove=remove;
    const report=await x.core.archiveCollection(x.col,undefined,{restoredOnly:true});
    assert.equal(report.archived,0);assert.ok(sync.existsSync(a.getFilePath()));
    assert.equal((await x.core.collectionDetails(x.col)).files[0].status,'local');
});

test('ambiguous 0.1.0 interrupted eviction with the original still local does not authorize selective release', async t => {
    const x=await fixture(); t.after(x.cleanup); const a=await x.item(41,'old-roll-back.pdf',[1]);
    await x.core.backupItem(a);
    Object.assign(x.core.state.entries['1/'+a.key], {archived:true,slot:a.getFilePath()});
    await x.core._save(); await x.core.close();
    const core=new BaiduArchiveCore(x.env);
    assert.equal((await core.collectionDetails(x.col)).files[0].status,'local');
    assert.equal((await core.archiveCollection(x.col,undefined,{restoredOnly:true})).archived,0);
    assert.ok(sync.existsSync(a.getFilePath()));
});

async function moveLinkedPDF(item, directory, name) {
    await fs.mkdir(directory,{recursive:true});
    const destination = path.join(await fs.realpath(directory),name);
    await fs.rename(item.getFilePath(),destination);
    item.attachmentPath = destination;
    item.getFilePath = () => destination;
    return destination;
}

for (const queuedFirst of [false, true]) {
    test('same-key rename and move preserve restore history with backup queue first = ' + queuedFirst, async t => {
        const x = await fixture(); t.after(x.cleanup);
        const item = await x.item(80,'paper.pdf',[1]);
        const key = '1/' + item.key;
        const original = await fs.readFile(item.getFilePath());
        let uploads = 0;
        const upload = x.backend.upload;
        x.backend.upload = (...args) => { uploads++; return upload(...args); };
        assert.equal((await x.core.archiveCollection(x.col)).archived,1);
        assert.equal(await x.core.ensureLocal(item),true);
        const old = {...x.core.state.entries[key]};
        const dest = await moveLinkedPDF(item,path.join(x.base,'organised'),'Author - Paper.pdf');
        if (queuedFirst) {
            assert.equal((await x.core.backupItem(item)).status,'relinked');
            assert.equal(x.core.state.entries[key].slot,dest);
            await x.core.close();
            x.core = new BaiduArchiveCore(x.env);
        }
        const result = await x.core.archiveCollection(x.col,undefined,{restoredOnly:true});
        assert.deepEqual(result.errors,[]); assert.equal(result.archived,1);
        assert.equal(sync.existsSync(dest),false); assert.equal(uploads,1);
        assert.equal(x.core.state.entries[key].remotePath,old.remotePath);
        assert.equal(x.core.state.entries[key].source,item.attachmentPath);
        assert.equal(await x.core.ensureLocal(item),true);
        assert.deepEqual(await fs.readFile(dest),original);
        assert.equal(sync.existsSync(old.slot),false);
    });
}

test('changed bytes, a new key, and moving outside the base do not transfer selective release history', async t => {
    const x = await fixture(); t.after(x.cleanup);
    const changed = await x.item(81,'old.pdf',[1]);
    const outside = await x.item(82,'other.pdf',[1]);
    await x.core.archiveCollection(x.col);
    await x.core.ensureLocal(changed); await x.core.ensureLocal(outside);
    const oldBytes = await fs.readFile(changed.getFilePath());
    await moveLinkedPDF(changed,x.base,'different.pdf');
    await fs.writeFile(changed.getFilePath(),Buffer.alloc(oldBytes.length,45));
    await moveLinkedPDF(outside,x.dir,'outside.pdf');
    const fresh = await x.item(83,'duplicate-bytes.pdf',[1]); await fs.writeFile(fresh.getFilePath(),oldBytes);
    const selective = () => x.core.archiveCollection(x.col,undefined,{restoredOnly:true});
    assert.equal((await selective()).archived,0);
    assert.equal((await x.core.backupItem(changed)).status,'uploaded');
    assert.equal((await x.core.backupItem(outside)).status,'skipped');
    await x.core.backupItem(fresh);
    assert.equal((await selective()).archived,0);
    for (const item of [changed,outside,fresh]) assert.equal(sync.existsSync(item.getFilePath()),true);
});

test('relinking preserves shared-file protection and never propagates previous path grants', async t => {
    const x = await fixture(); t.after(x.cleanup); const item = await x.item(84,'shared.pdf',[1],150);
    const key = '1/' + item.key;
    await x.core.archiveCollection(x.col); await x.core.ensureLocal(item);
    x.assignments.push({collectionID:3,itemID:150});
    assert.equal((await x.core.archiveCollection(x.col)).shared,1);
    assert.equal(x.core.state.permissions[key].path,await fs.realpath(item.getFilePath()));
    const dest = await moveLinkedPDF(item,x.base,'still-shared.pdf');
    const other = {...x.col,id:3};
    const result = await x.core.archiveCollection(other,undefined,{restoredOnly:true});
    assert.deepEqual(result.errors,[]); assert.equal(result.archived,0); assert.equal(result.shared,1);
    assert.deepEqual(x.core.state.permissions[key].edges,['3-150|/B']); assert.equal(sync.existsSync(dest),true);
});

test('a second link change during hash validation retains the old mapping and current file', async t => {
    const x = await fixture(); t.after(x.cleanup); const item = await x.item(85,'first.pdf',[1]);
    await x.core.archiveCollection(x.col); await x.core.ensureLocal(item);
    const key = '1/' + item.key, original = {...x.core.state.entries[key]};
    const dest = await moveLinkedPDF(item,x.base,'new.pdf');
    const hash = x.backend.sha256;
    x.backend.sha256 = async p => {
        const result = await hash(p);
        if (p === dest) {
            item.attachmentPath = 'attachments:something-else.pdf';
            item.getFilePath = () => path.join(x.base,'something-else.pdf');
        }
        return result;
    };
    await assert.rejects(x.core.backupItem(item),/链接或记录已改变/);
    assert.deepEqual(x.core.state.entries[key],original); assert.equal(sync.existsSync(dest),true);
});

test('a failed relink ledger write retries without reviving old membership permissions', async t => {
    const x = await fixture(); t.after(x.cleanup); const item = await x.item(86,'ledger.pdf',[1],150);
    await x.core.archiveCollection(x.col); await x.core.ensureLocal(item);
    x.assignments.push({collectionID:3,itemID:150}); await x.core.archiveCollection(x.col);
    const key = '1/' + item.key, old = {...x.core.state.entries[key]};
    assert.ok(x.core.state.permissions[key]);
    const dest = await moveLinkedPDF(item,x.base,'renamed.pdf');
    const write = x.env.IOUtils.writeJSON;
    x.env.IOUtils.writeJSON = async () => { throw Error('disk full'); };
    await assert.rejects(x.core.backupItem(item),/disk full/);
    assert.deepEqual(x.core.state.entries[key],old); assert.equal(x.core.state.permissions[key],undefined);
    x.env.IOUtils.writeJSON = write;
    assert.equal((await x.core.backupItem(item)).status,'relinked');
    const saved = await x.env.IOUtils.readJSON(x.core.ledger);
    assert.equal(saved.entries[key].slot,dest); assert.equal(saved.permissions[key],undefined);
});

test('when another PDF occupies an archived path, opening, automatic backup and group release preserve both versions', async t => {
    const x = await fixture(); t.after(x.cleanup);
    const cloud = await x.item(90,'assigned.pdf',[1]);
    const original = await fs.readFile(cloud.getFilePath());
    assert.equal((await x.core.archiveCollection(x.col)).archived,1);
    const key = '1/' + cloud.key, old = {...x.core.state.entries[key]};
    const occupying = await x.item(91,'other.pdf',[1]);
    const other = await fs.readFile(occupying.getFilePath());
    await moveLinkedPDF(occupying,x.base,'assigned.pdf');
    occupying.getFilePath = () => cloud.getFilePath();
    occupying.attachmentPath = cloud.attachmentPath;
    const uploaded = x.backend.upload;
    x.backend.upload = () => assert.fail('cloud-only mapping must be protected before any upload');
    await assert.rejects(x.core.ensureLocal(cloud),/占用/);
    await assert.rejects(x.core.backupItem(cloud),/占用/);
    const release = await x.core.archiveCollection(x.col);
    assert.equal(release.archived,0); assert.match(release.errors[0].message,/占用/);
    assert.deepEqual(await fs.readFile(occupying.getFilePath()),other);
    assert.deepEqual(x.core.state.entries[key],old);
    x.backend.upload = uploaded;
    await moveLinkedPDF(occupying,x.base,'elsewhere.pdf');
    assert.equal(await x.core.ensureLocal(cloud),true);
    assert.deepEqual(await fs.readFile(cloud.getFilePath()),original);
    assert.deepEqual(await fs.readFile(occupying.getFilePath()),other);
});

test('restore recovery verifies the destination and marks only aliases of the downloaded bytes as restored', async t => {
    const x = await fixture(); t.after(x.cleanup);
    const first = await x.item(92,'one.pdf',[1]), second = await x.item(93,'two.pdf',[1]);
    const one = await fs.readFile(first.getFilePath()), two = await fs.readFile(second.getFilePath());
    await x.core.archiveCollection(x.col);
    const key = '1/' + first.key;
    const winner = x.core.state.entries[key], other = x.core.state.entries['1/'+second.key];
    const dest = winner.slot;
    other.slot = dest;
    const pending = {kind:'restore',path:dest,held:path.join(path.dirname(dest),'.zotero-baidu-publish-'+'a'.repeat(24)),
        sha256:winner.sha256,ref:key};
    await fs.writeFile(dest,two); x.core.state.pending = pending;
    await assert.rejects(x.core.ensureLocal(first),/占用/);
    assert.deepEqual(await fs.readFile(dest),two);
    assert.equal(x.core.state.pending,null); assert.equal(winner.archived,true); assert.equal(other.archived,true);
    await fs.writeFile(dest,one);
    assert.equal(await x.core.ensureLocal(first),false);
    x.core.state.pending = pending;
    await x.core._recover();
    assert.equal(winner.archived,false); assert.equal(winner.wasArchived,true);
    assert.equal(other.archived,true); assert.equal(other.sha256,digest(two));
});

test('a cloud-only key relinked to another PDF cannot open, replace the original mapping or evict either file',async t=>{
    const x=await fixture(); t.after(x.cleanup);
    const a=await x.item(101,'original.pdf',[1],501);
    const original=await fs.readFile(a.getFilePath());
    const itemIdentity={id:a.id,key:a.key};
    await x.core.archiveCollection(x.col);
    const key='1/'+a.key;
    const old=structuredClone(x.core.state.entries[key]);
    const otherBytes=Buffer.alloc(original.length,45);
    // Another PDF occupies A's vacant name. Like Attanger's shared-source rename,
    // copy those bytes to a fresh name and relink A's existing key there.
    await fs.writeFile(old.slot,otherBytes);
    const linked=path.join(x.base,'renamed.pdf');
    await fs.copyFile(old.slot,linked);
    a.attachmentPath=linked; a.getFilePath=()=>linked;
    x.backend.upload=()=>assert.fail('do not upload conflicting bytes');
    await assert.rejects(x.core.ensureLocal(a),/附件链接已改变/);
    await assert.rejects(x.core.backupItem(a),/附件链接已改变/);
    for (const restoredOnly of [false,true]) {
        const result=await x.core.archiveCollection(x.col,undefined,{restoredOnly});
        assert.equal(result.archived,0);
        assert.match(result.errors[0].message,/附件链接已改变/);
    }
    await x.core.close();
    const reopened=new BaiduArchiveCore(x.env);
    await assert.rejects(reopened.ensureLocal(a),/附件链接已改变/);
    assert.deepEqual(reopened.state.entries[key],old);
    assert.deepEqual(x.remote.get(old.remotePath),original);
    assert.deepEqual(await fs.readFile(linked),otherBytes);
    assert.deepEqual(await fs.readFile(old.slot),otherBytes);
    assert.deepEqual({id:a.id,key:a.key},itemIdentity);
    // Removing the wrong new file alone must never materialize the archive to
    // this unconfirmed path. Reassigning the original link restores as usual.
    await fs.unlink(linked);
    await assert.rejects(reopened.ensureLocal(a),/新位置没有可核对的 PDF/);
    assert.equal(sync.existsSync(linked),false);
    a.attachmentPath=old.source; a.getFilePath=()=>old.slot;
    await fs.rename(old.slot,linked);
    assert.equal(await reopened.ensureLocal(a),true);
    assert.deepEqual(await fs.readFile(old.slot),original);
    assert.deepEqual(await fs.readFile(linked),otherBytes);
});

test('a byte-identical cloud-only relink can open and re-archive; another key never inherits that approval',async t=>{
    const x=await fixture(); t.after(x.cleanup);
    const a=await x.item(101,'original.pdf',[1]);
    const original=await fs.readFile(a.getFilePath());
    await x.core.archiveCollection(x.col);
    const old=structuredClone(x.core.state.entries['1/'+a.key]);
    const linked=path.join(await fs.realpath(x.base),'relocated.pdf');
    a.attachmentPath=linked; a.getFilePath=()=>linked;
    await fs.writeFile(linked,original);
    const fresh=await x.item(102,'also-same.pdf',[1]);
    await fs.writeFile(fresh.getFilePath(),original);
    assert.equal(await x.core.ensureLocal(a),false);
    const result=await x.core.archiveCollection(x.col,undefined,{restoredOnly:true});
    assert.equal(result.archived,1); assert.deepEqual(result.errors,[]);
    assert.equal(sync.existsSync(linked),false);
    assert.equal(sync.existsSync(fresh.getFilePath()),true);
    const mapped=x.core.state.entries['1/'+a.key];
    assert.equal(mapped.remotePath,old.remotePath); assert.equal(mapped.slot,linked);
    assert.equal(await x.core.ensureLocal(a),true);
    assert.deepEqual(await fs.readFile(linked),original);
});

test('shutdown before unlink restores the quarantined original and leaves the remaining files alone',async t=>{
    const x=await fixture(); t.after(x.cleanup);
    const a=await x.item(111,'first.pdf',[1]), b=await x.item(112,'second.pdf',[1]);
    const aBytes=await fs.readFile(a.getFilePath()), bBytes=await fs.readFile(b.getFilePath());
    let stop=false, calls=0;
    const free=x.backend.freeSpace;
    x.backend.freeSpace=async path=>{ calls++; stop=true; return free(path); };
    const report=await x.core.archiveCollection(x.col,null,{shouldStop:()=>stop});
    assert.equal(calls,1);
    assert.equal(report.cancelled,true);
    assert.equal(report.archived,0);
    assert.deepEqual(report.errors,[]);
    assert.deepEqual(await fs.readFile(a.getFilePath()),aBytes);
    assert.deepEqual(await fs.readFile(b.getFilePath()),bBytes);
    assert.equal(x.core.state.pending,null);
    assert.equal(x.core.state.entries['1/'+a.key].archived,false);
    assert.equal(x.core.state.entries['1/'+b.key],undefined);
    assert.equal((await x.core.archiveCollection(x.col,null,{shouldStop:()=>true})).cancelled,true);
    assert.equal(calls,1);
});

test('missing local CLI pauses a collection after one attempt and preserves both originals', async t=>{
    const x=await fixture(); t.after(x.cleanup);
    const a=await x.item(10,'alpha.pdf',[1]), b=await x.item(11,'beta.pdf',[1]);
    let attempts=0;
    x.backend.upload=async()=>{attempts++;throw Object.assign(Error('请选择可用的 bdpan。'),{code:'BAIDU_CLI_REQUIRED',reason:'unverified'});};
    const result=await x.core.archiveCollection(x.col);
    assert.deepEqual(result.requiredCLI,{state:'cliRequired',reason:'unverified',message:'请选择可用的 bdpan。'});
    assert.equal(result.archived,0); assert.equal(result.errors.length,1); assert.equal(attempts,1);
    assert.equal(await fs.readFile(a.getFilePath(),'utf8'),'%PDF alpha.pdf');
    assert.equal(await fs.readFile(b.getFilePath(),'utf8'),'%PDF beta.pdf');
});

test('clean relative-root migration keeps matching local copies and prior restore history, never trusts dates or old shared permissions', async t => {
    const x = await fixture(); t.after(x.cleanup);
    const cloud = await x.item(701, 'cloud.pdf', [1]);
    const copied = await x.item(702, 'copied.pdf', [1]);
    const restored = await x.item(703, 'restored.pdf', [1]);
    const conflict = await x.item(704, 'conflict.pdf', [1]);
    const archive = await x.core.archiveCollection(x.col);
    assert.equal(archive.archived, 4);
    assert.equal(await x.core.ensureLocal(restored), true);
    const backupOnly = await x.item(705, 'backed.pdf', [1]);
    await x.core.backupItem(backupOnly);
    const destination = path.join(x.dir, 'new-root');
    await fs.mkdir(destination);
    const itemList = [cloud,copied,restored,conflict,backupOnly];
    const location = item => path.join(destination,item.attachmentPath.slice(12));
    for (const item of [copied,restored]) {
        await fs.writeFile(location(item),x.remote.get(x.core._record(item).remotePath));
        await fs.utimes(location(item),new Date(86400000),new Date(86400000));
    }
    const occupant = Buffer.alloc(x.core._record(conflict).size, 33);
    await fs.writeFile(location(conflict),occupant);
    for (const item of itemList) item.getFilePath = () => location(item);
    const old = x.core.state.entries[x.core._ref(cloud)];
    delete old.basePath; delete old.relativePath; // genuine legacy relative source
    x.core.state.permissions[x.core._ref(copied)]={path:'old',hash:'old',edges:[]};
    await x.core._save(); await x.core.close();
    x.env.Zotero.Prefs.get = () => destination;
    const migrated = new BaiduArchiveCore(x.env);
    await migrated.init();
    assert.equal(migrated._record(cloud).slot,path.join(await fs.realpath(destination),'cloud.pdf'));
    assert.equal(migrated._record(copied).archived,false);
    assert.equal(migrated._record(copied).wasArchived,true);
    assert.equal(migrated._record(restored).slot,path.join(await fs.realpath(destination),'restored.pdf'));
    assert.equal(migrated._record(backupOnly).archived,false);
    assert.equal(migrated.state.permissions[migrated._ref(copied)],undefined);
    assert.deepEqual(await fs.readFile(location(conflict)),occupant);
    const next = await migrated.reconcileMigration();
    assert.equal(next.updated,0);
    assert.deepEqual(next.conflicts,[migrated._ref(conflict)]);
    assert.equal((await migrated.collectionDetails(x.col)).files.find(f=>f.fileName==='cloud.pdf').status,'cloud');
    assert.equal((await migrated.archiveCollection(x.col,undefined,{restoredOnly:true})).archived,2);
    assert.equal(await migrated.ensureLocal(cloud),true);
    assert.deepEqual(await fs.readFile(location(cloud)),x.remote.get(migrated._record(cloud).remotePath));
    assert.deepEqual(await fs.readFile(location(conflict)),occupant);
});

test('legacy absolute Windows source migrates into macOS using the supplied old root; no foreign path is probed', async t => {
    const x=await fixture();t.after(x.cleanup);
    const a=await x.item(711,'from-windows.pdf',[1]);
    await x.core.archiveCollection(x.col);
    const k=x.core._ref(a),record=x.core.state.entries[k];
    const oldRoot='E:\\Archive';
    record.source=record.slot=oldRoot+'\\from-windows.pdf';
    delete record.basePath; delete record.relativePath; delete x.core.state.basePath;
    a.attachmentPath=record.source;
    a.getFilePath=()=>{assert.ok(!a.attachmentPath.startsWith('E:'));return a.attachmentPath;};
    let saves=0;
    a.saveTx=async()=>{saves++;};
    const safeExists=x.env.IOUtils.exists;
    x.env.IOUtils.exists=p=>{assert.ok(!String(p).startsWith('E:'));return safeExists(p);};
    await x.core._save();
    const noGuess=await x.core.reconcileMigration();
    assert.deepEqual(noGuess.unresolved,[k]); assert.equal(saves,0);
    const fixed=await x.core.reconcileMigration(oldRoot);
    assert.equal(fixed.relinked,1);assert.equal(saves,1);assert.equal(a.key,'KEY711');
    assert.equal(record.relativePath,'from-windows.pdf');
    assert.equal(await x.core.ensureLocal(a),true);
    assert.deepEqual(await fs.readFile(a.getFilePath()),x.remote.get(record.remotePath));
});

test('migration never rebinds a user-relinked attachment, loses a reachable local original or follows a symlink', async t=>{
    const x=await fixture();t.after(x.cleanup);
    const a=await x.item(721,'held.pdf',[1]);a.attachmentPath=a.getFilePath();
    const b=await x.item(722,'other.pdf',[1]);
    const c=await x.item(723,'outside-target.pdf',[1]);
    await x.core.archiveCollection(x.col);
    await x.core.ensureLocal(a);
    const dest=path.join(x.dir,'moved');await fs.mkdir(dest);
    x.env.Zotero.Prefs.get=()=>dest;
    const foreign=path.join(x.dir,'different.pdf');await fs.writeFile(foreign,'unrelated');
    await fs.symlink(foreign,path.join(dest,'outside-target.pdf'));
    b.attachmentPath='attachments:different.pdf';b.getFilePath=()=>path.join(dest,'different.pdf');
    const report=await x.core.reconcileMigration(x.base);
    assert.equal(report.relinked,0);
    assert.deepEqual(new Set(report.unresolved),new Set([a,b,c].map(i=>x.core._ref(i))));
    assert.equal(await fs.readFile(foreign,'utf8'),'unrelated');
    assert.equal(await fs.readFile(a.getFilePath(),'utf8'),'%PDF held.pdf');
});

test('portable paths treat UNC only as historical metadata; local Windows drive paths reject aliases, ADS and traversal', async()=>{
    const z={isWin:true,Profile:{dir:'D:\\profile'},Prefs:{get:()=>'D:\\Papers'},
        Attachments:{resolveRelativePath:s=>'D:\\Papers\\'+s.slice(12).replaceAll('/','\\')}};
    const checked=[];
    const core=new BaiduArchiveCore({Zotero:z,PathUtils:{join:path.win32.join},backend:{
      safeWindowsPath:async(base,file)=>{checked.push(file);return file.includes('junction')?null:file;}
    }});
    assert.equal(core.relativePDFPath('e:\\Archive','E:/Archive/2022/paper.pdf'),'2022/paper.pdf');
    assert.equal(core.relativePDFPath('C:\\Archive','C:\\ARCHIVE\\other.pdf'),null);
    assert.equal(core.relativePDFPath('C:\\Archive','C:\\Archive-old\\other.pdf'),null);
    assert.equal(core.relativePDFPath('\\\\server\\share\\PDF','\\\\SERVER\\share\\PDF\\old\\a.pdf'),'old/a.pdf');
    assert.equal(core.relativePDFPath('/data/PDF','/data/PDF/old/a.pdf'),'old/a.pdf');
    assert.equal(core.resolveStoredPath('attachments:papers/x.pdf'),'D:\\Papers\\papers\\x.pdf');
    assert.equal(await core.safeDestination('papers/x.pdf'),'D:\\Papers\\papers\\x.pdf');
    for(const unsafe of ['../out.pdf','/etc/a.pdf','d:/other.pdf','folder\\bad.pdf','junction/x.pdf','CON.pdf','a:b.pdf','bad./a.pdf']) {
        assert.equal(await core.safeDestination(unsafe),null,unsafe);
    }
    for(const foreign of ['C:drive-relative.pdf','/Users/Else/x.pdf','\\\\server\\share\\a.pdf','\\\\?\\C:\\Papers\\a.pdf']) {
        assert.equal(core.resolveStoredPath(foreign),null);
    }
    assert.ok(checked.every(s=>s.startsWith('D:\\Papers')));
});

test('post-save notification fires only after a durable ledger write',async t=>{
    const x=await fixture();t.after(x.cleanup);await x.core.init();
    let seen=0;x.core.onLedgerSaved=()=>seen++;
    await x.core._save();assert.equal(seen,1);
    x.env.IOUtils.writeJSON=async()=>{throw new Error('fixture write failure');};
    await assert.rejects(x.core._save(),/fixture write failure/);assert.equal(seen,1);
});

test('Windows flow migrates an old Mac absolute key, restores it, then releases only through a verified exclusive handle', async t=>{
    const x=await fixture();t.after(x.cleanup);
    const a=await x.item(731,'paper.pdf',[1]);
    a.attachmentPath=a.getFilePath();
    await x.core.archiveCollection(x.col);
    const entry=x.core._record(a);
    const original=Buffer.from(x.remote.get(entry.remotePath));
    const oldRoot='/Users/old/Papers';
    entry.basePath=oldRoot;
    entry.source=entry.slot=oldRoot+'/paper.pdf';
    a.attachmentPath=entry.source;
    await x.core._save();await x.core.close();
    const windows=path.win32,base='D:\\Papers',profile='D:\\Profile';
    const translate=p=>{
        for(const [native,actual] of [[base,x.base],[profile,x.profile]]){
            if(p===native)return actual;
            if(p.startsWith(native+'\\'))return path.join(actual,...p.slice(native.length+1).split('\\'));
        }
        throw Error('Unexpected foreign or unsafe filesystem access: '+p);
    };
    const io=x.env.IOUtils,b=x.backend;
    const winIO={exists:p=>io.exists(translate(p)),makeDirectory:p=>io.makeDirectory(translate(p)),
        readJSON:p=>io.readJSON(translate(p)),writeJSON:(p,v)=>io.writeJSON(translate(p),v),
        getChildren:async p=>(await io.getChildren(translate(p))).map(v=>windows.join(p,path.basename(v))),
        copy:(p,q,o)=>io.copy(translate(p),translate(q),o),move:(p,q,o)=>io.move(translate(p),translate(q),o),
        remove:(p,o)=>{assert.doesNotMatch(p,/\\\.zotero-baidu-hold-/);return io.remove(translate(p),o);}};
    let allow=true,calls=0;
    const back={...b,canonicalPath(){throw Error('must check the drive through the Windows adapter');},
        stat:p=>b.stat(translate(p)),fileIdentity:p=>b.fileIdentity(translate(p)),freeSpace:p=>b.freeSpace(translate(p)),
        sha256:p=>b.sha256(translate(p)),upload:(p,k)=>b.upload(translate(p),k),download:(k,p)=>b.download(k,translate(p)),
        safeWindowsPath:(r,p)=>r===base && (p===base || p.startsWith(base+'\\')) ? p:null,
        removeHeldWindows:async(p,identity,expectedDigest)=>{
            calls++;assert.match(p,/\\\.zotero-baidu-hold-/);
            const actual=await b.fileIdentity(translate(p));assert.equal(actual.key,identity.key);
            assert.equal(await b.sha256(translate(p)),expectedDigest);
            if(!allow)return false;
            await fs.unlink(translate(p));return true;
        }};
    const z={...x.env.Zotero,isWin:true,Profile:{dir:profile},Prefs:{get:()=>base}};
    a.getFilePath=()=>{
        if(a.attachmentPath.startsWith('/'))throw Error('Zotero must not probe a foreign source');
        return a.attachmentPath.startsWith('attachments:')?windows.join(base,a.attachmentPath.slice(12)):a.attachmentPath;
    };
    let nativeSaves=0;
    a.saveTx=async()=>{nativeSaves++;};
    const core=new BaiduArchiveCore({Zotero:z,IOUtils:winIO,PathUtils:{join:windows.join,parent:windows.dirname,filename:windows.basename},backend:back});
    await core.init();
    assert.equal(a.attachmentPath,windows.join(base,'paper.pdf'));
    assert.equal(nativeSaves,1);
    assert.equal((await core.collectionDetails(x.col)).files[0].status,'cloud');
    assert.equal(await core.ensureLocal(a),true);
    assert.deepEqual(await fs.readFile(translate(a.getFilePath())),original);
    allow=false;
    const busy=await core.archiveCollection(x.col,undefined,{restoredOnly:true});
    assert.equal(busy.skipped,1);assert.equal(busy.archived,0);assert.deepEqual(busy.errors,[]);
    assert.deepEqual(await fs.readFile(translate(a.getFilePath())),original);
    allow=true;
    const archived=await core.archiveCollection(x.col,undefined,{restoredOnly:true});
    assert.equal(archived.archived,1);assert.equal(calls,2);assert.deepEqual(archived.errors,[]);
    assert.equal(await winIO.exists(a.getFilePath()),false);
    assert.equal(await core.ensureLocal(a),true);
    assert.deepEqual(await fs.readFile(translate(a.getFilePath())),original);
});

test('retry after a failed migration ledger write persists the already reconciled state',async t=>{
    const x=await fixture();t.after(x.cleanup);
    const a=await x.item(741,'retry.pdf',[1]);await x.core.archiveCollection(x.col);
    const old=x.core.state.entries[x.core._ref(a)];delete old.basePath;delete old.relativePath;
    await x.core._save();
    const real=x.env.IOUtils.writeJSON;
    x.env.IOUtils.writeJSON=async()=>{throw Error('simulated atomic publication failure');};
    await assert.rejects(x.core.reconcileMigration(),/simulated atomic publication failure/);
    assert.equal((await x.env.IOUtils.readJSON(x.core.ledger)).entries[x.core._ref(a)].relativePath,undefined);
    x.env.IOUtils.writeJSON=real;
    await x.core.reconcileMigration();
    assert.equal((await x.env.IOUtils.readJSON(x.core.ledger)).entries[x.core._ref(a)].relativePath,'retry.pdf');
    assert.equal(await x.core.ensureLocal(a),true);
});

test('failed-only retries snapshot the exact requested keys and never touch a new or unrelated PDF', async t => {
    const x=await fixture();t.after(x.cleanup);
    const retry=await x.item(1,'retry.pdf',[2]);retry.key='RETRY001';
    const other=await x.item(2,'new.pdf',[1]);other.key='OTHER001';
    const old=await x.item(3,'moved.pdf',[3]);old.key='MOVED001';
    const unavailable=await x.item(4,'missing.pdf',[2]);unavailable.key='MISSIN01';unavailable.getFilePath=()=>null;
    const trash=await x.item(5,'trash.pdf',[2],5,1);trash.key='TRASH001';
    const hashes=[],objects=[],events=[];
    const hash=x.backend.sha256;x.backend.sha256=async p=>{hashes.push(p);return hash(p);};
    x.backend.remotePresence=async key=>{objects.push(key);return 'missing';};
    const keys=[retry.key,old.key,trash.key,unavailable.key,'GONE0001',retry.key];
    const task=x.core.archiveCollection(x.col,s=>events.push(s),{retryKeys:keys});
    keys.push(other.key);
    const result=await task;
    assert.equal(result.archived,1);assert.equal(objects.length,1);assert.equal(events.at(-1).total,1);
    assert.deepEqual(new Set(result.resolvedKeys),new Set([retry.key,old.key,trash.key,'GONE0001']));
    for(const item of [other,old,trash]) {assert.equal(sync.existsSync(item.getFilePath()),true);assert.equal(hashes.includes(item.getFilePath()),false);}
    assert.equal(sync.existsSync(retry.getFilePath()),false);
    for(const invalid of [null,undefined,123,'RETRY001',['BAD'],['RETRY001',null],Array(1)]) {
        await assert.rejects(x.core.archiveCollection(x.col,null,{retryKeys:invalid}));
    }
    const empty=await x.core.archiveCollection(x.col,null,{retryKeys:[]});assert.equal(empty.archived,0);assert.equal(objects.length,1);
});

test('failed-only retries keep unselected aliases, hard links and mixed collection permissions untouched', async t => {
    const x=await fixture();t.after(x.cleanup);
    const a=await x.item(1,'aliases.pdf',[1]);a.key='ALIAS001';
    const b=await x.item(2,'aliases.pdf',[1]);b.key='ALIAS002';
    const shared=await x.item(3,'shared.pdf',[1,3]);shared.key='SHARE001';
    const hard=await x.item(4,'hard.pdf',[1]);hard.key='HARD0001';await fs.link(hard.getFilePath(),path.join(x.base,'other-link.pdf'));
    let lookups=0;x.backend.remotePresence=async()=>{lookups++;return 'missing';};
    let r=await x.core.archiveCollection(x.col,null,{retryKeys:[a.key,shared.key,hard.key]});
    assert.equal(r.archived,0);assert.equal(r.shared,2);assert.equal(r.skipped,1);assert.equal(lookups,0);assert.deepEqual(r.resolvedKeys,[]);
    assert.deepEqual(x.core.state.permissions,{});
    const events=[];x.backend.upload=async()=>{throw Error('upload denied');};
    r=await x.core.archiveCollection(x.col,v=>events.push(v),{retryKeys:[a.key,b.key]});
    assert.deepEqual(r.errors.map(e=>e.key).sort(),[a.key,b.key]);assert.deepEqual(r.resolvedKeys,[]);
    assert.equal(r.failedFiles,1);assert.equal(events.at(-1).completed,1);assert.equal(events.at(-1).total,1);
    assert.equal(sync.existsSync(a.getFilePath()),true);
});

test('retry adopts a preexisting unrecorded cloud object only after full readback, and never uploads on an inconclusive listing', async t => {
    const x=await fixture();t.after(x.cleanup);
    const good=await x.item(1,'readable.pdf',[1]);good.key='READ0001';
    const bad=await x.item(2,'corrupt.pdf',[1]);bad.key='BAD00001';
    const denied=await x.item(3,'denied.pdf',[1]);denied.key='DENIED01';
    const absent=await x.item(4,'absent.pdf',[1]);absent.key='ABSENT01';
    const keys=[];
    for(const it of [good,bad,denied,absent])keys.push(x.backend.pathForDigest(await x.backend.sha256(it.getFilePath())));
    x.remote.set(keys[0],await fs.readFile(good.getFilePath()));x.remote.set(keys[1],Buffer.from('changed'));
    const uploads=[],reads=[];const upload=x.backend.upload,download=x.backend.download;
    x.backend.upload=async(src,key)=>{uploads.push(key);return upload(src,key);};
    x.backend.download=async(key,dest)=>{reads.push(key);if(key===keys[2])throw Error('download errno 20013');return download(key,dest);};
    x.backend.remotePresence=async key=>{if(key===keys[2])throw Error('listing denied');return key===keys[3]?'missing':key===keys[1]?'unknown':'present';};
    const r=await x.core.archiveCollection(x.col,null,{retryKeys:[good.key,bad.key,denied.key,absent.key]});
    assert.equal(r.archived,2);assert.equal(r.fullVerified,2);assert.deepEqual(uploads,[keys[3]]);assert.equal(reads.length,4);
    assert.deepEqual(new Set(r.resolvedKeys),new Set([good.key,absent.key]));
    assert.deepEqual(r.errors.map(e=>e.key).sort(),[bad.key,denied.key]);
    for(const it of [bad,denied])assert.equal(sync.existsSync(it.getFilePath()),true);
    assert.equal(x.core.state.entries['1/'+denied.key],undefined);
});

test('failed-only re-archive preserves restored-only scope and stops if a new physical alias arrives during verification', async t => {
    const x=await fixture();t.after(x.cleanup);
    const restored=await x.item(1,'restored.pdf',[1]);restored.key='RESTORE1';
    const cloud=await x.item(2,'archived.pdf',[1]);cloud.key='CLOUD001';
    await x.core.archiveCollection(x.col);await x.core.ensureLocal(restored);
    const fresh=await x.item(3,'fresh.pdf',[1]);fresh.key='FRESH001';
    x.backend.remotePresence=async()=> 'present';
    const download=x.backend.download;
    x.backend.download=async(...args)=>{await download(...args);const alias=await x.item(4,'restored.pdf',[1]);alias.key='ALIAS004';for(const o of x.changes)o.notify('add','item',[alias.id]);};
    const r=await x.core.archiveCollection(x.col,null,{retryKeys:[restored.key,cloud.key,fresh.key],restoredOnly:true});
    assert.equal(r.archived,0);assert.equal(r.alreadyArchived,1);assert.equal(r.shared,1);assert.deepEqual(r.resolvedKeys,[cloud.key]);
    assert.equal(sync.existsSync(fresh.getFilePath()),true);assert.equal(sync.existsSync(restored.getFilePath()),true);
    assert.equal(x.core.state.entries['1/'+fresh.key],undefined);assert.deepEqual(x.core.state.permissions,{});
});

test('a membership change during the final scan retains an uncertain pending retry key', async t => {
    const x=await fixture();t.after(x.cleanup);
    const item=await x.item(7,'moving.pdf',[3]);item.key='MOVED007';
    let dbChange=0,scans=0;const inventory=x.core._inventory.bind(x.core);
    x.env.Zotero.DB.valueQueryAsync=async()=>dbChange;
    x.core._inventory=async collection=>{
        const result=await inventory(collection);
        if(++scans===2)x.assignments.push({itemID:item.id,collectionID:1});
        dbChange++;
        return result;
    };
    const r=await x.core.archiveCollection(x.col,null,{retryKeys:[item.key]});
    assert.equal(scans,2);assert.equal(r.archived,0);assert.deepEqual(r.resolvedKeys,[]);
    assert.ok(sync.existsSync(item.getFilePath()));
});
