const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const sync = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
require('./addon/backend.js');
require('./addon/baiduConnection.js');

async function setup(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'zotero-bdpan-discovery-'));
    t.after(() => fs.rm(dir,{recursive:true,force:true}));
    const profile = path.join(dir,'profile'), home = path.join(dir,'home'), prefs = new Map();
    await fs.mkdir(profile);
    const source = path.join(home,'.local','bin','bdpan');
    await fs.mkdir(path.dirname(source),{recursive:true});
    global.Components = {interfaces:{nsIFile:{}}};
    global.ChromeUtils = {importESModule:()=>({Subprocess:{}})};
    global.Services = {appinfo:{XPCOMABI:'x86_64-gcc3'},dirsvc:{get:()=>({path:home})},
        prefs:{getStringPref:(key,fallback)=>prefs.get(key) ?? fallback,setStringPref:(key,val)=>prefs.set(key,val)},
        uuid:{generateUUID:crypto.randomUUID}};
    global.Zotero = {isMac:true,File:{pathToFile:file=>({isSymlink:()=>sync.lstatSync(file).isSymbolicLink()})}};
    global.PathUtils = {join:path.join,profileDir:profile};
    global.IOUtils = {
        async stat(file) {
            try {
                const s = await fs.stat(file);
                return {type:s.isFile()?'regular':'directory',size:s.size,permissions:s.mode & 0o777};
            } catch (e) {
                if (e.code === 'ENOENT') e.name='NotFoundError'; throw e;
            }
        },
        computeHexDigest:async file=>crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex'),
        exists:sync.existsSync,read:async (file,{maxBytes})=>(await fs.readFile(file)).subarray(0,maxBytes),
        makeDirectory:(file,opts)=>fs.mkdir(file,{recursive:true,mode:opts.permissions}),
        copy:(a,b)=>fs.copyFile(a,b,sync.constants.COPYFILE_EXCL),setPermissions:fs.chmod,
        move:fs.rename,remove:file=>fs.rm(file,{force:true})
    };
    const backend = new BaiduArchiveBackend();
    const valid = Buffer.from('verified synthetic CLI; never execute');
    backend.binaryDigest = crypto.createHash('sha256').update(valid).digest('hex');
    backend.binarySize = valid.length;
    const envCandidates = backend.getCLICandidates.bind(backend);
    // All tests use only this disposable home and runtime.
    backend.getCLICandidates = () => envCandidates().filter(file=>file.startsWith(dir+'/'));
    const target = path.join(profile,'baidu-archive-runtime','bdpan-3.9.0-'+backend.binaryDigest.slice(0,12));
    const calls = [];
    backend.run = async (file,args)=>{
        assert.equal(file,target); assert.deepEqual(await fs.readFile(file),valid);
        calls.push(args);
        return {code:0,stdout:'{"authenticated":false,"has_valid_token":false}'};
    };
    return {backend,auth:new BaiduArchiveConnection(backend),dir,source,prefs,valid,target,calls,envCandidates};
}

test('clean install discovers and rechecks only supported locations; a prior verified runtime still works',async t=>{
    const x = await setup(t);
    assert.deepEqual(x.envCandidates(),[x.source,'/usr/local/bin/bdpan']);
    assert.equal((await x.auth.status()).reason,'missing');
    assert.equal((await x.auth.beginAuthorization()).state,'cliRequired');
    assert.equal(x.calls.length,0);
    await fs.writeFile(x.source,x.valid);
    assert.equal((await x.auth.status()).state,'login');
    assert.equal(x.calls.length,1);
    assert.equal(x.calls[0][0],'whoami');
    assert.equal(x.calls[0].includes('--auth-confirmed'),false);
    assert.equal((await fs.stat(x.target)).mode & 0o777,0o700);
    await fs.unlink(x.source);
    assert.equal(await x.backend.getCLI(),x.target);
    // Previously cached paths are never trusted after their contents change.
    await fs.writeFile(x.target,Buffer.alloc(x.valid.length,1));
    const wrong=await x.auth.status();
    assert.equal(wrong.state,'cliRequired'); assert.equal(wrong.reason,'unverified'); assert.equal(x.calls.length,1);
    await fs.writeFile(x.source,x.valid);
    assert.equal((await x.auth.status()).state,'login');
    assert.deepEqual(await fs.readFile(x.target),x.valid);
});

test('wrong platform, ARM64 binary and failed file selection yield distinct diagnostics without spawning a tool',async t=>{
    const x = await setup(t);
    await fs.writeFile(x.source,Buffer.from([0xcf,0xfa,0xed,0xfe,12,0,0,1]));
    assert.equal((await x.auth.status()).reason,'architecture');
    assert.equal((await x.auth.setCLIPath(x.source)).reason,'architecture');
    assert.equal((await x.auth.setCLIPath('../relative/bdpan')).reason,'unverified');
    assert.equal(x.prefs.size,0); assert.equal(x.calls.length,0);
    Services.appinfo.XPCOMABI='aarch64-gcc3';
    assert.equal((await x.auth.status()).reason,'platform');
    assert.equal(x.calls.length,0);
    Services.appinfo.XPCOMABI='x86_64-gcc3';
    const alternative=path.join(x.dir,'custom-bdpan');
    await fs.writeFile(alternative,x.valid);
    assert.equal((await x.auth.setCLIPath(alternative)).state,'login');
    assert.equal(x.prefs.get('extensions.baidu-archive.cliPath'),alternative);
    assert.deepEqual(await fs.readFile(alternative),x.valid);
    assert.equal(x.calls.length,1);
});

test('an upstream replacement during copying cannot populate the executable cache or launch a CLI',async t=>{
    const x=await setup(t);
    await fs.writeFile(x.source,x.valid);
    const beforeCopy=IOUtils.copy;
    IOUtils.copy=async (...args)=>{await fs.writeFile(x.source,'replaced by updater'); return beforeCopy(...args);};
    const result=await x.auth.status();
    assert.equal(result.reason,'unverified');
    assert.equal(x.calls.length,0);
    assert.equal(sync.existsSync(x.target),false);
    assert.deepEqual(await fs.readdir(path.dirname(x.target)),[]);
});

test('a copied symbolic link is never made executable or published as the private snapshot',async t=>{
    const x=await setup(t);
    await fs.writeFile(x.source,x.valid,{mode:0o600});
    IOUtils.copy=(source,destination)=>fs.symlink(source,destination);
    assert.equal((await x.auth.status()).reason,'unverified');
    assert.equal((await fs.stat(x.source)).mode & 0o777,0o600);
    assert.equal(sync.existsSync(x.target),false);
    assert.equal(x.calls.length,0);
});
