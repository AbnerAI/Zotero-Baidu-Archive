async function runSmoke(rootURI) {
    const root = PathUtils.parent(Zotero.Profile.dir);
    const marker = await IOUtils.readJSON(PathUtils.join(root,"synthetic-smoke.json"));
    if (marker.kind !== "zba-native" || marker.base !== PathUtils.join(root,"linked") ||
        marker.base !== Zotero.Prefs.get("baseAttachmentPath") || Zotero.DataDirectory.dir !== PathUtils.join(root,"data")) return;
    const report = {};
    const check = (value, message) => { if (!value) throw Error(message); };
    try {
        await Zotero.initializationPromise;
        for (let i=0; i<500 && !Zotero.BaiduArchive; i++) await new Promise(r=>setTimeout(r,100));
        const plugin = Zotero.BaiduArchive;
        check(plugin?.migration,"Plugin did not initialize");
        await plugin.queue.stop();
        const b = plugin.backend;
        report.abi = Services.appinfo.XPCOMABI;
        // The only permitted vendor invocation is the offline version check.
        b.command = async () => { throw Error("External cloud command is disabled in this fixture"); };
        const exe = await b.getCLI();
        const version = await b.run(exe,["version","--no-check-update"]);
        check(!version.code && /3\.9\.0/.test(version.stdout + version.stderr),"Official CLI failed to start");
        if (Zotero.isWin) {
            Services.scriptloader.loadSubScriptWithOptions(rootURI+"platform-smoke.js",{target:globalThis,ignoreCache:true});
            report.ntfs = await globalThis.testWindowsBackend(b, marker.base);
        }
        const path = PathUtils.join(marker.base,"Smoke paper.pdf");
        await IOUtils.writeUTF8(path,"%PDF-1.4\nSynthetic test fixture\n%%EOF\n",{noOverwrite:true});
        const collection=new Zotero.Collection();collection.name="Synthetic";await collection.saveTx();
        const item=new Zotero.Item("journalArticle");item.setField("title","Synthetic paper");item.setCollections([collection.id]);await item.saveTx();
        const pdf=await Zotero.Attachments.linkFromFile({file:path,parentItemID:item.id,contentType:"application/pdf"});
        const bytes=await IOUtils.read(path);
        b.cloudIdentity=async()=>null;
        b.upload=async(src,key)=>{check(await b.sha256(src)===await b.sha256(path),"Upload differs");return key;};
        b.download=async(key,dest)=>IOUtils.write(dest,bytes,{noOverwrite:true});
        const saved=await plugin.migration.prepare();
        check(saved.total===1,"First portable index did not include local PDF");
        const result=await plugin.migration.restore(undefined,saved.file);
        check(result.local===1 && result.conflicts===0,"Local PDF failed to migrate");
        let archived;
        for (let i=0;i<15;i++) {
            archived=await plugin.core.archiveCollection(collection);
            if (archived.archived || archived.errors.length) break;
            await new Promise(r=>setTimeout(r,500));
        }
        check(archived.archived===1 && !await IOUtils.exists(path),"Archive failed: "+JSON.stringify(archived.errors));
        check(await plugin.core.ensureLocal(pdf) && await IOUtils.exists(path),"Double-click restore failed");
        report.passed=true;
    } catch (e) { report.passed=false;report.error=String(e);report.stack=e.stack; }
    await IOUtils.writeJSON(PathUtils.join(root,"report.json"),report,{flush:true});
    Services.startup.quit(Services.startup.eForceQuit);
}
function startup({rootURI}) { setTimeout(()=>runSmoke(rootURI),600); }
function shutdown() {}
function install() {}
function uninstall() {}
