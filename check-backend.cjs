const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
require("./addon/backend.js");

async function testPartialCleanup() {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), "zotero-bdpan-part-"));
    try {
        const folder = path.join(profile, "baidu-attachment-archive");
        await fs.mkdir(folder);
        global.Zotero = { Profile: { dir: profile } };
        global.PathUtils = { join: path.join, filename: path.basename };
        global.IOUtils = {
            getChildren: async dir => (await fs.readdir(dir)).map(name => path.join(dir, name)),
            remove: (file, options) => fs.rm(file, { force: options.ignoreAbsent })
        };
        const b = Object.create(BaiduArchiveBackend.prototype);
        const remote = b.pathForDigest("ab".repeat(32));
        const name = ".zotero-baidu-verify-" + "a".repeat(24);
        const local = path.join(folder, name);
        b.command = async () => {
            await fs.writeFile(local + ".part", "partial test payload", { flag: "wx" });
            throw new Error("transfer interrupted");
        };
        await assert.rejects(b.download(remote, local), /transfer interrupted/);
        assert.deepEqual(await fs.readdir(folder), []);

        await fs.writeFile(local + ".part", "existing partial");
        await assert.rejects(b.download(remote, local), /已存在/);
        assert.equal(await fs.readFile(local + ".part", "utf8"), "existing partial");
        await fs.unlink(local + ".part");
        await fs.symlink(path.join(profile, "absent"), local + ".part");
        await assert.rejects(b.download(remote, local), /已存在/);
        assert.equal((await fs.lstat(local + ".part")).isSymbolicLink(), true);
        await assert.rejects(b.download(remote, path.join(profile, name)), /专用/);
    }
    finally {
        await fs.rm(profile, { recursive: true, force: true });
    }
}

test("download partial cleanup and ownership guards",testPartialCleanup);

test('Windows path validation rejects remote, reparse, case-sensitive siblings, aliases and non-directory ancestors',()=>{
    const vm = require('node:vm');
    const sandbox={};
    const source=require('node:fs').readFileSync(require.resolve('./addon/backend.js'),'utf8');
    vm.runInNewContext(source+'\nglobalThis.files = Object.create(BaiduArchiveWindowsFiles.prototype)',sandbox);
    const files=sandbox.files;
    const base='C:\\Docs', D=0x10;
    const entries=new Map([['C:\\',D],[base,D],['C:\\docs',D],['C:\\docs\\paper.pdf',0],
        [base+'\\child',D],[base+'\\junction',D|0x400],[base+'\\paper.pdf',0],[base+'\\online.pdf',0x400000]]);
    files.checkVolume=root=>{if (root!=='C:\\') throw Error('Not fixed local NTFS');};
    files.attributes=p=>entries.has(p) ? entries.get(p) : null;
    files.open=p=>p; files.finalPath=(h,p)=>p; files.handleInfo=h=>[entries.get(h)]; files.closeHandle=()=>{};
    assert.equal(files.underBase(base,base),base);
    assert.equal(files.underBase(base,base+'\\new\\paper.pdf'),base+'\\new\\paper.pdf');
    assert.equal(files.underBase(base,'C:\\docs\\paper.pdf'),null);
    for(const p of [base+'\\junction\\next.pdf',base+'\\online.pdf',base+'\\paper.pdf\\other',base+'\\..\\other',
        base+'\\AUX.txt',base+'\\COM¹.pdf',base+'\\note:stream',base+'\\folder.\\a',base+'\\bad \\a',
        '\\\\server\\share\\A.pdf','Z:\\A.pdf','C:relative','\\\\?\\C:\\A.pdf']){
        assert.throws(()=>files.underBase(base,p),p);
    }
});

test('Windows deletion rechecks exact content, link count, consent and exclusive handle before marking delete',async()=>{
    const vm=require('node:vm'), sandbox={};
    vm.runInNewContext(require('node:fs').readFileSync(require.resolve('./addon/backend.js'),'utf8')+
        '\nglobalThis.files = Object.create(BaiduArchiveWindowsFiles.prototype)',sandbox);
    const files=sandbox.files, id={key:'volume:inode',nlink:1,size:12,mtime:'time'};
    const held='C:\\A\\.zotero-baidu-hold-'+'A'.repeat(24), hash='a'.repeat(64), handle={};
    let deletes=0, closes=0, observed=id, inUse=false, content=hash;
    files.c={uint8_t:Object.assign(v=>({address:()=>({v})}),{size:1})};
    files.canonical=p=>p;files.open=(p,exclusive)=>{assert.ok(exclusive);return inUse ? null : handle;};
    files.finalPath=(h,p)=>{assert.equal(h,handle);return p;}; files.readIdentity=()=>observed;
    files.digestHandle=async h=>{assert.equal(h,handle);return content;};
    files.setInfo=(h,code,ptr,size)=>{assert.equal(h,handle);assert.equal(code,4);assert.equal(ptr.v,1);assert.equal(size,1);deletes++;return 1;};
    files.closeHandle=h=>{assert.equal(h,handle);closes++;};
    assert.equal(await files.removeHeld('C:\\A\\real.pdf',id,hash),false);
    inUse=true;assert.equal(await files.removeHeld(held,id,hash),false);inUse=false;
    observed={...id,nlink:2};assert.equal(await files.removeHeld(held,id,hash),false);observed=id;
    content='b'.repeat(64);assert.equal(await files.removeHeld(held,id,hash),false);content=hash;
    assert.equal(await files.removeHeld(held,id,hash,()=>false),false);
    assert.equal(deletes,0);assert.equal(closes,3);
    assert.equal(await files.removeHeld(held,id,hash),true);assert.equal(deletes,1);assert.equal(closes,4);
});
