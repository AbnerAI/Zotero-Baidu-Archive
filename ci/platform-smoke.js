// Loaded only in the disposable Windows CI profile. No Baidu account or network.
globalThis.testWindowsBackend = async function (backend, testRoot) {
    const passed = [];
    function check(value, name) {
        if (!value) throw new Error("Windows native smoke: " + name);
        passed.push(name);
    }
    const root = PathUtils.join(testRoot,"native-ntfs-" + Zotero.Utilities.randomString(16));
    await IOUtils.makeDirectory(root,{ignoreExisting:false});
    const source = PathUtils.join(root,"论文 A.pdf");
    const held = PathUtils.join(root,".zotero-baidu-hold-" + Zotero.Utilities.randomString(24));
    const secondName = PathUtils.join(root,"hard-link.pdf");
    const junction = PathUtils.join(root,"junction");
    const target = PathUtils.join(root,"target");
    const bytes = new TextEncoder().encode("%PDF-1.4\nWindows 本地附件\n%%EOF");
    await IOUtils.write(source,bytes,{mode:"create"});
    await IOUtils.makeDirectory(target,{ignoreExisting:false});
    const hash = await backend.sha256(source);
    const native = backend.winFiles;
    const c = native.c, lib = native.lib;
    const addHardLink = lib.declare("CreateHardLinkW",c.winapi_abi,c.int32_t,c.char16_t.ptr,c.char16_t.ptr,c.voidptr_t);
    const removeDir = lib.declare("RemoveDirectoryW",c.winapi_abi,c.int32_t,c.char16_t.ptr);
    // Seed a real junction in the disposable test tree. All path values are
    // process-environment arguments; the PowerShell script is constant.
    const powershell = PathUtils.join(Services.env.get("SystemRoot"),"System32","WindowsPowerShell","v1.0","powershell.exe");
    const process = await backend.proc.call({command:powershell,
        arguments:["-NoLogo","-NoProfile","-NonInteractive","-Command",
            "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:BA_TEST_JUNCTION -Target $env:BA_TEST_TARGET | Out-Null"],
        environmentAppend:true,environment:{BA_TEST_JUNCTION:junction,BA_TEST_TARGET:target},stderr:"stdout"});
    const result = await Promise.all([process.wait(),process.stdout.readString()]);
    check(result[0].exitCode === 0,"create NTFS junction fixture");
    try {
        check(await backend.safeWindowsPath(root,source) === source,"native Unicode path");
        check(await backend.safeWindowsPath(root,PathUtils.join(root,"missing","later.pdf")) === PathUtils.join(root,"missing","later.pdf"),"safe missing suffix");
        check(await backend.safeWindowsPath(root,junction) === null,"reject junction itself");
        check(await backend.safeWindowsPath(root,PathUtils.join(junction,"future.pdf")) === null,"reject junction ancestor");
        check(await backend.safeWindowsPath(root,root + "\\..\\outside.pdf") === null,"reject traversal");
        const identity = await backend.fileIdentity(source);
        check(identity.nlink === 1 && identity.size === bytes.length && identity.allocatedBytes >= 0,"native file identity and allocation");
        check(!(await backend.isOpen(source)),"idle PDF may be archived");
        await IOUtils.move(source,held,{noOverwrite:true});
        check((await backend.fileIdentity(held)).key === identity.key,"rename preserves NTFS file ID");
        const reader = native.create(held,0x80000000,7,null,3,0,null);
        check(c.cast(reader,c.intptr_t).value.toString() !== "-1","reader handle opened");
        try {
            check(await backend.isOpen(held),"open PDF detected");
            check(!await backend.removeHeldWindows(held,identity,hash),"reader prevents unlink");
        } finally { native.closeHandle(reader); }
        check(!!addHardLink(secondName,held,null),"create real hard link");
        check((await backend.fileIdentity(held)).nlink === 2,"native hard-link count");
        check(!await backend.removeHeldWindows(held,identity,hash),"hard link prevents unlink");
        await IOUtils.remove(secondName);
        check(!await backend.removeHeldWindows(held,identity,"0".repeat(64)),"checksum mismatch prevents unlink");
        check(!await backend.removeHeldWindows(held,{...identity,key:"different-file"},hash),"file ID mismatch prevents unlink");
        check(!await backend.removeHeldWindows(held,identity,hash,() => false),"late pause prevents unlink");
        check(await backend.sha256(held) === hash,"preserved original bytes");
        check(await backend.removeHeldWindows(held,identity,hash),"verified exclusive-handle unlink");
        check(!await IOUtils.exists(held),"released path removed");
    } finally {
        // RemoveDirectoryW unlinks only the junction itself.
        if (!removeDir(junction)) throw new Error("Cannot remove disposable junction");
    }
    return passed;
};
