const test = require('node:test');
const assert = require('node:assert/strict');
require('./addon/statusColumn.js');
test('native column counts physical PDFs and explains shared / restored / missing states', () => {
    const column = new BaiduArchiveStatusColumn({Zotero:{}});
    const group={collections:new Set([1,2]),unfiled:false};
    column.ancestors=new Map([[1,new Set([1])],[2,new Set([2])]]);
    const refs=['cloud','restored','backed','missing'].map((state,i)=>({groupKey:String(i),state,group,location:({cloud:'cloud',restored:'both',backed:'both',missing:'missing'})[state]}));
    refs.push(refs[0]); column.byID.set(10,refs);
    const win={ZoteroPane:{getSelectedCollection:()=>({id:1})}};
    const d=column._display(10,win);
    assert.equal(d.icons,'☁️ 1 · 💻☁️ 2 · ⚠️ 1');
    assert.equal(d.detail,'仅云端 1 · 已取回 1 · 共用保留 1 · 本地缺失 1');
    assert.deepEqual(column._display(99,win),{icons:'',detail:''});
    column.byID.set(1,[refs[1]]);
    assert.deepEqual(column._display(1,win),{icons:'💻☁️',detail:'已取回'});
});
test('SHA verification binds matching local bytes to a stable version and avoids rehashing unchanged files',async()=>{
    let size=9,mtime=24,calls=0,digest='original', editDuringRead=false;
    const column=new BaiduArchiveStatusColumn({IOUtils:{
        stat:async()=>({type:'regular',size,lastModified:mtime,creationTime:1}),
        computeHexDigest:async p=>{ calls++; if (editDuringRead) column._invalidateHash(p); return digest; }
    }});
    const p='/volume/paper.pdf';
    assert.equal((await column._proof(p,new Set([9]))).digest,'original');
    assert.equal((await column._proof(p,new Set([9]))).digest,'original');
    assert.equal(calls,1);
    size=11; assert.equal((await column._proof(p,new Set([9]))).digest,null);
    assert.equal(calls,1);
    size=9; mtime++;digest='edited';
    assert.equal((await column._proof(p,new Set([9]))).digest,'edited');
    assert.equal(calls,2);
    mtime++;editDuringRead=true; assert.equal(await column._proof(p,new Set([9])),null);
});
test('for exact same path strongest proof wins; distinct case-sensitive filenames remain distinct',()=>{
    const column=new BaiduArchiveStatusColumn({});const group={collections:new Set(),unfiled:true};
    const create=(groupKey,state,location)=>({groupKey,state,location,group});
    column.byID.set(23,[create('/a.pdf','local','local'),create('/a.pdf','backed','both'),create('/A.pdf','local','local')]);
    assert.equal(column._display(23,null).icons,'💻☁️ 1 · 💻 1');
});

test('a different PDF occupying an archived path is distinguished from a restored PDF edited locally',async()=>{
    const source='/managed/paper.pdf';
    const entry={source,archived:true,size:20,sha256:'original'};
    const column=new BaiduArchiveStatusColumn({
        Zotero:{Libraries:{userLibraryID:1}, Attachments:{LINK_MODE_LINKED_FILE:2},
            DB:{queryAsync:async sql=>sql.includes('itemAttachments')
                ? [{id:1,parent:2,source,akey:'A',trash:0}] : []}},
        core:{displayPath:p=>p,state:{entries:{'1/A':entry}},_hasMapping:()=>true,_wasArchived:()=>true},
        IOUtils:{exists:async()=>true,stat:async()=>({type:'regular',size:20,lastModified:5,creationTime:1}),
            computeHexDigest:async()=>'different'}
    });
    await column._scan();
    assert.equal(column._display(1,null).icons,'⚠️ 占用');
    assert.match(column._display(2,null).detail,/当前链接指向的 PDF 与此附件原归档的内容不同/);
    entry.source='/managed/previous-name.pdf';
    await column._scan();
    assert.equal(column._display(1,null).icons,'⚠️ 占用');
    entry.source=source;
    entry.archived=false;
    await column._scan();
    assert.deepEqual(column._display(1,null),{icons:'💻',detail:'已取回，本地已修改'});
});

test('Windows column resolves portable sources and never stats a foreign, UNC or unsafe reparse link',async()=>{
    require('./addon/core.js');
    const P=require('node:path').win32;
    const base='C:\\Library', remote='1'.repeat(64);
    const input=['attachments:old/one.pdf',P.join(base,'local.pdf'),'\\\\server\\share\\foreign.pdf',
      '/Users/old/foreign.pdf',P.join(base,'junction','redirection.pdf')];
    const rows=input.map((source,i)=>({id:i+1,parent:999,source,akey:'A'+i,trash:0}));
    const z={isWin:true,Profile:{dir:'C:\\Profile'},Prefs:{get:()=>base},Libraries:{userLibraryID:1},
        Attachments:{LINK_MODE_LINKED_FILE:2,resolveRelativePath:s=>P.join(base,s.slice(12))},
        DB:{queryAsync:async q=>q.includes('itemAttachments')?rows:[]}};
    const checked=[];
    const io={exists:p=>{checked.push(p);return p===input[1];}};
    const core=new BaiduArchiveCore({Zotero:z,IOUtils:io,PathUtils:{join:P.join},backend:{
      pathForDigest:d=>d,safeWindowsPath:(r,p)=>p===r||p.startsWith(base+'\\')&&!p.includes('junction')?p:null
    }});
    core.state={entries:{'1/A0':{source:input[0],slot:P.join(base,'old','one.pdf'),archived:true,size:20,sha256:remote,remotePath:remote}}};
    const column=new BaiduArchiveStatusColumn({Zotero:z,IOUtils:io,core});
    await column._scan();
    assert.deepEqual(checked.sort(),[P.join(base,'old','one.pdf'),input[1]].sort());
    assert.equal(column._display(1,null).icons,'☁️');
    assert.equal(column._display(2,null).icons,'💻');
    assert.equal(column._display(3,null).icons,'待核对');
});
