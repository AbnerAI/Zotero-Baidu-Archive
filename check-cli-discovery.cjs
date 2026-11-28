const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const sync = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
require('./addon/backend.js');
require('./addon/baiduConnection.js');

async function setup(t, abi='x86_64-gcc3') {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'zotero-bdpan-discovery-'));
    t.after(() => fs.rm(dir,{recursive:true,force:true}));
    const profile = path.join(dir,'profile'), home = path.join(dir,'home'), prefs = new Map();
    await fs.mkdir(profile);
    const source = path.join(home,'.local','bin','bdpan');
    await fs.mkdir(path.dirname(source),{recursive:true});
    global.Components = {interfaces:{nsIFile:{}}};
    global.ChromeUtils = {importESModule:()=>({Subprocess:{}})};
    global.Services = {appinfo:{XPCOMABI:abi},dirsvc:{get:()=>({path:home})},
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
    const fingerprint = backend.cliBuild;
    const valid = Buffer.from('verified synthetic CLI; never execute: '+abi);
    const testHash = crypto.createHash('sha256').update(valid).digest('hex');
    backend.cliBuild = {...fingerprint, sha256:testHash, size:valid.length};
    const envCandidates = backend.getCLICandidates.bind(backend);
    // All tests use only this disposable home and runtime.
    backend.getCLICandidates = () => envCandidates().filter(file=>file.startsWith(dir+'/'));
    const target = path.join(profile,'baidu-archive-runtime','bdpan-3.9.0-'+testHash.slice(0,12));
    const calls = [];
    backend.run = async (file,args)=>{
        assert.equal(file,target); assert.deepEqual(await fs.readFile(file),valid);
        calls.push(args);
        return {code:0,stdout:'{"authenticated":false,"has_valid_token":false}'};
    };
    return {backend,auth:new BaiduArchiveConnection(backend),dir,source,prefs,valid,target,calls,envCandidates,fingerprint};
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

test('Intel Zotero reports an ARM64 selection and accepts a verified Intel executable',async t=>{
    const x = await setup(t);
    await fs.writeFile(x.source,Buffer.from([0xcf,0xfa,0xed,0xfe,12,0,0,1]));
    assert.equal((await x.auth.status()).reason,'architecture');
    assert.equal((await x.auth.setCLIPath(x.source)).reason,'architecture');
    assert.equal((await x.auth.setCLIPath('../relative/bdpan')).reason,'unverified');
    assert.equal(x.prefs.size,0); assert.equal(x.calls.length,0);
    const alternative=path.join(x.dir,'custom-bdpan');
    await fs.writeFile(alternative,x.valid);
    assert.equal((await x.auth.setCLIPath(alternative)).state,'login');
    assert.equal(x.prefs.get('extensions.baidu-archive.cliPath'),alternative);
    assert.deepEqual(await fs.readFile(alternative),x.valid);
    assert.equal(x.calls.length,1);
});

for (const abi of ['aarch64-gcc3','arm64-gcc3']) {
    test('native Apple Silicon selects the ARM64 pin and rejects Intel bytes: '+abi, async t=>{
        const x=await setup(t,abi);
        assert.equal(x.fingerprint.size,17002002);
        assert.equal(x.fingerprint.sha256,'fb590b99c5eee7223cc035883ebb9e8d1dab77fc827cdd5e7d25f67efaffc1dc');
        const missing=await x.auth.status();
        assert.equal(missing.reason,'missing'); assert.match(missing.message,/Apple Silicon/);
        await fs.writeFile(x.source,Buffer.from([0xcf,0xfa,0xed,0xfe,7,0,0,1]));
        const wrong=await x.auth.setCLIPath(x.source);
        assert.equal(wrong.reason,'architecture'); assert.match(wrong.message,/Apple Silicon/);
        await fs.writeFile(x.source,Buffer.from([0xcf,0xfa,0xed,0xfe,12,0,0,1]));
        assert.equal((await x.auth.setCLIPath(x.source)).reason,'unverified');
        assert.equal(x.calls.length,0);
        await fs.writeFile(x.source,x.valid);
        assert.equal((await x.auth.setCLIPath(x.source)).state,'login');
        assert.equal(x.calls.length,1); assert.equal(await x.backend.getCLI(),x.target);
    });
}

test('unsupported macOS architectures and non-macOS hosts cannot launch a local tool',async t=>{
    const x=await setup(t);
    assert.equal(x.fingerprint.sha256,'470092e8eeae2cf232348c28b2e4da043510d7134fa41b6fdf521ab6d0917a8f');
    for(const [isMac,abi] of [[true,'ppc-gcc3'],[false,'aarch64-gcc3'],[false,'x86_64-gcc3']]){
        Zotero.isMac=isMac; Services.appinfo.XPCOMABI=abi;
        const backend=new BaiduArchiveBackend();
        await assert.rejects(backend.prepareCLI(),error=>error.reason==='platform');
    }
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

test('Windows x64 ABI discovers local exes, rejects non-x64 PE and uses a reverified private .exe', async t=>{
    const x = await setup(t);
    const win = path.win32;
    Zotero.isMac = false; Zotero.isWin = true;
    Services.appinfo.XPCOMABI = 'x86_64-msvc';
    const data = new Map(), runs=[];
    const home='C:\\Users\\Alice', local=win.join(home,'AppData','Local');
    const profile=win.join(home,'ZoteroProfile');
    Services.dirsvc.get = which => ({path:which==='LocalAppData' ? local : home});
    global.PathUtils = {join:win.join,profileDir:profile};
    global.IOUtils = {
        stat:async file=>{
            if (!data.has(file)) throw Object.assign(new Error(),{name:'NotFoundError'});
            return {type:'regular',size:data.get(file).length};
        },
        read:async (file,{maxBytes})=>data.get(file).subarray(0,maxBytes),
        computeHexDigest:async file=>crypto.createHash('sha256').update(data.get(file)).digest('hex'),
        exists:async file=>data.has(file),makeDirectory:async()=>{},
        copy:async (a,b)=>data.set(b,Buffer.from(data.get(a))), move:async (a,b)=>{data.set(b,data.get(a));data.delete(a);},
        remove:async a=>{data.delete(a);}
    };
    Zotero.File.pathToFile = () => ({isSymlink:()=>false});
    const backend=new BaiduArchiveBackend(), auth=new BaiduArchiveConnection(backend);
    const pin=backend.cliBuild;
    assert.equal(pin.sha256,'508d05417f29cea545846ac02ef32cbed288d5304a394c43c15b2150265235ae');
    assert.equal(pin.size,18136064);
    const source=win.join(local,'bdpan','bdpan.exe');
    assert.deepEqual(backend.getCLICandidates(),[source,win.join(home,'.local','bin','bdpan.exe')]);
    backend.safeWindowsPath = (base,p) => p.startsWith(base+'\\') && p;
    backend.run = async cmd=>{runs.push(cmd);return {code:0,stdout:'{"authenticated":false,"has_valid_token":false}'};};
    assert.equal((await auth.status()).reason,'missing');
    for (const invalid of ['bdpan.exe','C:relative','\\\\server\\share\\bdpan.exe','C:\\A\\..\\bdpan.exe','C:\\A\\bdpan.exe:s','C:\\NUL.foo']) {
        assert.equal((await auth.setCLIPath(invalid)).reason,'unverified',invalid);
    }
    const pe=Buffer.alloc(256); pe.write('MZ',0); pe.writeUInt32LE(128,0x3c); pe.write('PE',128);
    pe.writeUInt16LE(0xaa64,132); data.set(source,pe);
    assert.equal((await auth.setCLIPath(source)).reason,'architecture');
    pe.writeUInt16LE(0x8664,132);
    assert.equal((await auth.setCLIPath(source)).reason,'unverified'); assert.deepEqual(runs,[]);
    const sha=crypto.createHash('sha256').update(pe).digest('hex');
    backend.cliBuild={...pin,sha256:sha,size:pe.length};
    assert.equal((await auth.setCLIPath(source)).state,'login');
    const cached=win.join(profile,'baidu-archive-runtime','bdpan-3.9.0-'+sha.slice(0,12)+'.exe');
    assert.deepEqual(runs,[cached]); assert.deepEqual(data.get(cached),pe);
    data.delete(source); assert.equal(await backend.getCLI(),cached);
    data.set(cached,Buffer.alloc(pe.length)); assert.equal((await auth.status()).reason,'unverified');
    backend.safeWindowsPath=()=>null; assert.equal((await auth.status()).reason,'unverified');
    Services.appinfo.XPCOMABI='aarch64-msvc'; assert.equal((await new BaiduArchiveConnection(new BaiduArchiveBackend()).status()).reason,'platform');
});
