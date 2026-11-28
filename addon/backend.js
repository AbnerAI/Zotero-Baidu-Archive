/* Local desktop adapter for the official Baidu personal CLI. */
// Fingerprints verified against the executables and checksums in Baidu's 3.9.0 archives.
const BDPAN_WINDOWS_X64 = {label:"Windows x64", size:18136064,
    sha256:"508d05417f29cea545846ac02ef32cbed288d5304a394c43c15b2150265235ae"};
const BDPAN_MAC_BUILDS = {
    x86_64: {label:"macOS Intel", cpu:0x01000007, size:17996720,
        sha256:"470092e8eeae2cf232348c28b2e4da043510d7134fa41b6fdf521ab6d0917a8f"},
    aarch64: {label:"macOS Apple Silicon (ARM64)", cpu:0x0100000c, size:17002002,
        sha256:"fb590b99c5eee7223cc035883ebb9e8d1dab77fc827cdd5e7d25f67efaffc1dc"}
};
globalThis.BaiduArchiveBackend = class BaiduArchiveBackend {
    constructor() {
        const cpu = Services.appinfo.XPCOMABI.split("-")[0];
        this.cliBuild = Zotero.isMac ? BDPAN_MAC_BUILDS[cpu === "arm64" ? "aarch64" : cpu] :
            Zotero.isWin && cpu === "x86_64" ? BDPAN_WINDOWS_X64 : null;
        this.cli = null;
        this.proc = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs").Subprocess;
    }

    pathForDigest(sha256) {
        if (!/^[a-f0-9]{64}$/.test(sha256)) {
            throw new Error("无效的附件 SHA-256");
        }
        return "ZoteroArchive/v1/" + sha256.slice(0, 2) + "/" + sha256 + ".pdf";
    }

    checkRemote(path) {
        const match = /^ZoteroArchive\/v1\/([a-f0-9]{2})\/([a-f0-9]{64})\.pdf$/.exec(path);
        if (!match || path !== this.pathForDigest(match[2])) {
            throw new Error("不是本插件的归档路径");
        }
    }

    sha256(path) {
        return IOUtils.computeHexDigest(path, "sha256");
    }

    async stat(path) {
        try {
            return await IOUtils.stat(path);
        }
        catch (error) {
            if (error.name === "NotFoundError") return null;
            throw error;
        }
    }

    get winFiles() {
        if (!this._winFiles) this._winFiles = new BaiduArchiveWindowsFiles();
        return this._winFiles;
    }

    close() {
        this._winFiles?.close();
        this._winFiles = null;
    }

    safeWindowsPath(base, path) {
        try { return this.winFiles.underBase(base, path); }
        catch (_) { return null; }
    }

    removeHeldWindows(path, identity, hash, canCommit) {
        return this.winFiles.removeHeld(path, identity, hash, canCommit);
    }

    canonicalPath(path) {
        if (Zotero.isWin) return this.winFiles.canonical(path);
        const file = Zotero.File.pathToFile(path);
        file.normalize();
        return file.path;
    }

    freeSpace(directory) {
        return Zotero.File.pathToFile(directory).diskSpaceAvailable;
    }

    async fileIdentity(path) {
        if (!(await this.stat(path))) return null;
        if (Zotero.isWin) return this.winFiles.identity(path);
        const { code, stdout } = await this.run("/usr/bin/stat", [
            "-L", "-f", "%d:%i:%l:%b:%z:%c:%m", path
        ]);
        const parts = stdout.trim().split(":");
        if (code || parts.length !== 7 || parts.some(part => !/^\d+$/.test(part))) {
            throw new Error("无法确认附件在本地磁盘上的身份");
        }
        const [device, inode, links, blocks, bytes, ctime, mtime] = parts;
        return {
            key: device + ":" + inode,
            nlink: Number(links),
            allocatedBytes: Number(blocks) * 512,
            size: Number(bytes),
            ctime: Number(ctime),
            mtime: Number(mtime)
        };
    }

    async isOpen(path) {
        if (Zotero.isWin) return this.winFiles.isOpen(path);
        // macOS kills the protected lsof executable when launched by this Zotero
        // build. libproc can query the same vnode from the existing app process.
        const { ctypes: c } = ChromeUtils.importESModule("resource://gre/modules/ctypes.sys.mjs");
        const lib = c.open("/usr/lib/libproc.dylib");
        try {
            const list = lib.declare("proc_listpidspath", c.default_abi, c.int,
                c.uint32_t, c.uint32_t, c.char.ptr, c.uint32_t, c.voidptr_t, c.int);
            const pidBuffer = c.int.array(64);
            const pids = pidBuffer();
            // PROC_ALL_PIDS = 1 and flags = 0 include every accessible process
            // and open mode. A single returned pid suffices to block eviction.
            const bytes = list(1, 0, path, 0, pids.address(), pidBuffer.size);
            if (bytes === 0) return false;
            if (bytes > 0 && bytes % c.int.size === 0 && pids[0] > 0) return true;
            throw new Error("无法确认文件是否仍在其他程序中打开");
        }
        finally {
            lib.close();
        }
    }

    async run(command, args, onUploadProgress, onProcessStarted) {
        const process = await this.proc.call({
            command, arguments: args, stderr: "pipe", environmentAppend: true, environment: { LC_ALL: "C" }
        });
        // The connection wizard owns its short-lived login/status child and
        // can terminate that child when its window closes or the call times out.
        onProcessStarted?.(process);
        // Download progress can be large. Keep only a bounded tail; always drain both pipes.
        async function drain(pipe) {
            const decoder = new TextDecoder();
            let tail = "";
            let unfinished = "";
            function observe(text, eof) {
                if (!onUploadProgress) return;
                const lines = (unfinished + text).split(/[\r\n]/);
                unfinished = eof ? "" : lines.pop().slice(-4096);
                for (const line of lines) {
                    const plain = line.replace(/\x1b\[[0-9;?]*[a-z]/gi, "").trim();
                    if (!plain.startsWith("上传进度")) continue;
                    // Only explicit, integer byte counts. Percentages, rates and
                    // rounded MiB values cannot identify the uploaded byte count.
                    const count = plain.match(/(?:[\s(:：(])(\d+)\s*(?:B|字节|bytes)?\s*\/\s*(\d+)\s*(?:B|字节|bytes)(?=$|[\s),，])/);
                    if (!count) continue;
                    const bytes = Number(count[1]);
                    const total = Number(count[2]);
                    if (Number.isSafeInteger(bytes) && Number.isSafeInteger(total) && total > 0 && bytes <= total) {
                        try { onUploadProgress({ bytes, total }); } catch (_) { /* Display only. */ }
                    }
                }
            }
            for (;;) {
                const chunk = await pipe.read();
                const eof = chunk.byteLength === 0;
                const text = eof ? decoder.decode() : decoder.decode(chunk, { stream: true });
                observe(text, eof);
                tail = (tail + text).slice(-262144);
                if (eof) return tail;
            }
        }
        // Gecko closes the child's stdin itself on exit. Very short-lived
        // commands (notably stat) can finish before our EOF reaches the worker.
        const closeInput = process.stdin.close().catch(error => {
            if (error.errorCode !== this.proc.ERROR_END_OF_FILE) throw error;
        });
        const [result, stdout, stderr] = await Promise.all([
            process.wait(), drain(process.stdout), drain(process.stderr), closeInput
        ]);
        return { code: result.exitCode, stdout, stderr };
    }

    cliError(reason) {
        const name = this.cliBuild?.label;
        const messages = {
            missing: `未找到百度官方工具。请安装 bdpan 3.9.0 的 ${name} 版，然后重新检查。`,
            unverified: `百度工具未通过校验。请选择官方 bdpan 3.9.0 的 ${name} 可执行文件。`,
            architecture: `所选工具与当前 Zotero 的架构不符。请选择 ${name} 版 bdpan 3.9.0。`,
            platform: "此版本支持 Windows x64 和 macOS（Intel 或 Apple Silicon）版 Zotero。"
        };
        return Object.assign(new Error(messages[reason]), {code:"BAIDU_CLI_REQUIRED", reason});
    }

    checkCLIPlatform() {
        if (!this.cliBuild) throw this.cliError("platform");
    }

    getCLICandidates() {
        const home = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
        const selected = Services.prefs.getStringPref("extensions.baidu-archive.cliPath", "");
        if (Zotero.isWin) {
            const local = Services.dirsvc.get("LocalAppData", Components.interfaces.nsIFile).path;
            return [selected, PathUtils.join(local, "bdpan", "bdpan.exe"),
                PathUtils.join(home, ".local", "bin", "bdpan.exe")].filter(path => this.absoluteCLIPath(path));
        }
        return [selected, PathUtils.join(home, ".local", "bin", "bdpan"), "/usr/local/bin/bdpan"]
            .filter(path => this.absoluteCLIPath(path));
    }

    absoluteCLIPath(path) {
        return typeof path === "string" && (Zotero.isWin ? !!windowsLocalPath(path) : path.startsWith("/"));
    }

    async inspectCLI(path) {
        try {
            const info = await this.stat(path);
            if (!info) return "missing";
            if (info.type !== "regular") return "unverified";
            if (info.size === this.cliBuild.size && await this.sha256(path) === this.cliBuild.sha256) return "verified";
            if (Zotero.isWin) {
                const bytes = await IOUtils.read(path, {maxBytes:4096});
                if (bytes.length < 64 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return "unverified";
                const pe = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const offset = pe.getUint32(0x3c, true);
                if (offset <= bytes.length - 6 && pe.getUint32(offset, true) === 0x00004550
                        && pe.getUint16(offset + 4, true) !== 0x8664) return "architecture";
                return "unverified";
            }
            // Report a known architecture mismatch separately from a damaged or different build.
            const bytes = await IOUtils.read(path, {maxBytes:8});
            if (bytes.length === 8) {
                const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const cpu = header.getUint32(4, true);
                if (header.getUint32(0, true) === 0xfeedfacf && cpu !== this.cliBuild.cpu
                        && Object.values(BDPAN_MAC_BUILDS).some(build => build.cpu === cpu)) return "architecture";
            }
        } catch (_) { /* Unreadable or replaced before verification. */ }
        return "unverified";
    }

    async setCLIPath(path) {
        this.checkCLIPlatform();
        if (!this.absoluteCLIPath(path)) throw this.cliError("unverified");
        const reason = await this.inspectCLI(path);
        if (reason !== "verified") throw this.cliError(reason);
        Services.prefs.setStringPref("extensions.baidu-archive.cliPath", path);
    }

    async prepareCLI() {
        this.checkCLIPlatform();
        const folder = PathUtils.join(PathUtils.profileDir, "baidu-archive-runtime");
        const target = PathUtils.join(folder, "bdpan-3.9.0-" + this.cliBuild.sha256.slice(0, 12) + (Zotero.isWin ? ".exe" : ""));
        if (Zotero.isWin && !this.safeWindowsPath(PathUtils.profileDir, target)) throw this.cliError("unverified");
        // Earlier builds populated this private cache from the XPI. A verified
        // copy can be reused without redistributing the vendor executable.
        if (await IOUtils.exists(folder) && Zotero.File.pathToFile(folder).isSymlink()) {
            throw this.cliError("unverified");
        }
        const cached = await this.stat(target);
        if (cached && (cached.type !== "regular" || Zotero.File.pathToFile(target).isSymlink())) {
            throw this.cliError("unverified");
        }
        if (cached && cached.size === this.cliBuild.size && await this.sha256(target) === this.cliBuild.sha256) {
            if (!Zotero.isWin && Number.isInteger(cached.permissions) && !(cached.permissions & 0o100)) await IOUtils.setPermissions(target,0o700);
            return target;
        }
        let reason = cached ? "unverified" : "missing";
        for (const source of new Set(this.getCLICandidates())) {
            const inspected = await this.inspectCLI(source);
            if (inspected !== "verified") {
                if (inspected !== "missing" && reason === "missing") reason = inspected;
                continue;
            }
            // Execute only a verified snapshot in the private profile. A package
            // manager or official updater may replace the original at any time.
            await IOUtils.makeDirectory(folder, {permissions:0o700, ignoreExisting:true});
            const scratch = PathUtils.join(folder, "runtime-" + Services.uuid.generateUUID().toString() + ".tmp");
            try {
                await IOUtils.copy(source, scratch, {noOverwrite:true});
                if ((Zotero.isWin && !this.safeWindowsPath(folder, scratch)) || Zotero.File.pathToFile(scratch).isSymlink()
                        || await this.sha256(scratch) !== this.cliBuild.sha256) {
                    throw this.cliError("unverified");
                }
                if (!Zotero.isWin) await IOUtils.setPermissions(scratch, 0o700);
                await IOUtils.move(scratch, target);
                return target;
            } finally {
                await IOUtils.remove(scratch, {ignoreAbsent:true});
            }
        }
        throw this.cliError(reason);
    }

    getCLI() {
        // Share concurrent checks, but verify again before subsequent execution.
        if (!this.cli) this.cli = this.prepareCLI().finally(() => { this.cli = null; });
        return this.cli;
    }

    async command(args, onUploadProgress) {
        const { code, stdout } = await this.run(await this.getCLI(), args.concat([
            "--json", "--no-check-update", "--auth-flow", "cli",
            "--skill-name", "baidu-drive", "--skill-version", "v1.7.8",
            "--agentname", "zotero-baidu-archive"
        ]), onUploadProgress);
        // The CLI uses JSON even for authorization errors. Do not log its raw output,
        // which may contain an OAuth link or account-specific information.
        // Unlike mutations, a successful directory listing has a bare JSON array.
        if (args[0] === "ls" && code === 0 && stdout.trimStart().startsWith("[")) {
            return JSON.parse(stdout.trim());
        }
        const start = stdout.search(/\{\s*"code"\s*:/);
        let reply;
        if (start >= 0) {
            try { reply = JSON.parse(stdout.slice(start)); } catch (_) {}
        }
        if (code !== 0 || reply?.code !== 0 || !reply.data) {
            const status = reply?.data?.status;
            if (status === "confirmation_required" || status === "authorization_required") {
                const error = new Error("需要连接百度网盘。请在 Zotero 的「工具 → 连接百度网盘」中完成授权后重试。");
                error.code = "BAIDU_AUTH_REQUIRED";
                throw error;
            }
            const upstream = String(reply?.error || "");
            const errno = upstream.match(/\berrno\s*[=:]\s*(-?\d+)\b/i)?.[1];
            const reason = errno ? "errno " + errno : code ? "退出码 " + code : "百度工具未返回成功结果";
            const error = new Error("百度网盘操作失败（" + args[0] + "，" + reason + "）");
            if (errno) error.baiduErrno = Number(errno);
            throw error;
        }
        return reply.data;
    }

    // A failed upload can still have created the object. Look for the exact
    // path before retrying. Only an exhausted, well-formed listing proves absence.
    async remotePresence(remotePath) {
        this.checkRemote(remotePath);
        const shard = remotePath.slice(0, remotePath.lastIndexOf("/"));
        const pageSize = 50;
        const seen = new Set();
        for (let start = 0; ; start += pageSize) {
            let entries;
            try {
                entries = await this.command(["ls", shard, "--limit", String(pageSize), "--start", String(start)]);
            }
            catch (error) {
                if (error.code === "BAIDU_AUTH_REQUIRED" || error.code === "BAIDU_CLI_REQUIRED") throw error;
                return error.baiduErrno === 31066 && start === 0 ? "missing" : "unknown";
            }
            if (!Array.isArray(entries) || entries.length > pageSize) return "unknown";
            for (const row of entries) {
                const path = typeof row?.path === "string" ? row.path.replace(/^\/apps\/bdpan\//, "") : "";
                if (path === remotePath) return row.isdir === false ? "present" : "unknown";
                if (path.slice(0, path.lastIndexOf("/")) !== shard || seen.has(path)) return "unknown";
                seen.add(path);
            }
            if (entries.length < pageSize) return "missing";
        }
    }

    async cloudIdentity(remotePath) {
        this.checkRemote(remotePath);
        const shard = remotePath.slice(0, remotePath.lastIndexOf("/"));
        let entries;
        try {
            entries = await this.command(["ls", shard]);
        }
        catch (_) {
            // This account may permit direct downloads but disallow listing.
            return null;
        }
        if (!Array.isArray(entries)) return null;
        const matches = entries.filter(row => row && (row.path === "/apps/bdpan/" + remotePath
            || row.path === remotePath));
        if (matches.length !== 1) return null;
        const row = matches[0];
        // Baidu can transform its "md5" field. Bind it as an opaque value to
        // the independently verified SHA-256; do not compare it to a local MD5.
        if (row.isdir !== false || typeof row.fsid !== "string" || !/^[1-9]\d*$/.test(row.fsid)
            || typeof row.md5 !== "string" || !/^[a-zA-Z0-9]{32}$/.test(row.md5)
            || !Number.isSafeInteger(row.size) || row.size <= 0) return null;
        const parseTime = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value)
            ? Date.parse(value) : NaN;
        const ctime = parseTime(row.server_ctime);
        const mtime = parseTime(row.server_mtime);
        if (!Number.isFinite(ctime) || !Number.isFinite(mtime)) return null;
        return { id: row.fsid, md5: row.md5, size: row.size,
            ctime: new Date(ctime).toISOString(), mtime: new Date(mtime).toISOString() };
    }

    async upload(localPath, remotePath, onProgress) {
        this.checkRemote(remotePath);
        const data = await this.command(["upload", localPath, remotePath], onProgress);
        const actual = String(data.remote_path || "").replace(/^\/apps\/bdpan\//, "");
        if (actual !== remotePath || !["created", "unchanged"].includes(data.action)) {
            throw new Error("百度网盘返回的归档位置或写入状态不符");
        }
        return actual;
    }

    async download(remotePath, localDest, onProgress) {
        this.checkRemote(remotePath);
        const folder = PathUtils.join(Zotero.Profile.dir, "baidu-attachment-archive");
        const name = PathUtils.filename(localDest);
        if (!/^\.zotero-baidu-(verify|restore)-[a-z0-9]{24}$/i.test(name)
            || localDest !== PathUtils.join(folder, name)) {
            throw new Error("下载目标必须在插件专用的临时目录中");
        }
        // bdpan resumes at <destination>.part. Reject an existing name (even a
        // dangling symlink) before taking responsibility for either path.
        const partial = localDest + ".part";
        const names = (await IOUtils.getChildren(folder)).map(path => PathUtils.filename(path).toLowerCase());
        if (names.includes(name.toLowerCase()) || names.includes(name.toLowerCase() + ".part")) {
            throw new Error("下载临时文件已存在");
        }
        // bdpan writes its response body here before atomically publishing the
        // finished download. Stop sampling before cleanup, even after a failure.
        let active = true;
        let timer;
        let lastReported = -1;
        const report = size => {
            if (onProgress && active && Number.isSafeInteger(size) && size >= 0 && size !== lastReported) {
                lastReported = size;
                try { onProgress({ bytes: size }); } catch (_) { /* Display only. */ }
            }
        };
        const sample = async () => {
            try { report((await this.stat(partial))?.size); } catch (_) { /* Transfer errors are handled below. */ }
            if (active) timer = setTimeout(sample, 500);
        };
        if (onProgress) timer = setTimeout(sample, 500);
        try {
            await this.command(["download", remotePath, localDest]);
            const result = await this.stat(localDest);
            if (!result || result.type !== "regular") throw new Error("未生成完整下载文件");
            report(result.size);
        }
        finally {
            active = false;
            if (timer !== undefined) clearTimeout(timer);
            await IOUtils.remove(partial, { ignoreAbsent: true });
        }
    }
};

// Win32 extended prefixes are added only after validating a plain drive path.
// DOS devices, alternate data streams and names changed by Win32 normalization
// could otherwise refer to a different object than the attachment selected.
function windowsLocalPath(input) {
    if (typeof input !== "string") return null;
    let path = input.replace(/\//g,"\\");
    if (!/^[A-Za-z]:\\/.test(path)) return null;
    if (path.length > 3 && path.endsWith("\\")) path = path.slice(0,-1);
    const components = path.slice(3).split("\\");
    if (path.length > 3 && components.some(part => !part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part)
        || /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[1-9¹²³])(?:\.|$)/i.test(part))) return null;
    return path[0].toUpperCase() + path.slice(1);
}

class BaiduArchiveWindowsFiles {
    constructor() {
        const {ctypes:c} = ChromeUtils.importESModule("resource://gre/modules/ctypes.sys.mjs");
        this.c = c;
        const lib = this.lib = c.open("kernel32.dll");
        const ptr = c.voidptr_t, wide = c.char16_t.ptr, DWORD = c.uint32_t, BOOL = c.int32_t;
        const bind = (name, result, ...args) => lib.declare(name, c.winapi_abi, result, ...args);
        try {
            this.create = bind("CreateFileW",ptr,wide,DWORD,DWORD,ptr,DWORD,DWORD,ptr);
            this.closeHandle = bind("CloseHandle",BOOL,ptr);
            this.fileAttrs = bind("GetFileAttributesW",DWORD,wide);
            this.driveType = bind("GetDriveTypeW",DWORD,wide);
            this.volumeInfo = bind("GetVolumeInformationW",BOOL,wide,wide,DWORD,ptr,ptr,ptr,wide,DWORD);
            this.getFinalName = bind("GetFinalPathNameByHandleW",DWORD,ptr,wide,DWORD,DWORD);
            this.getInfo = bind("GetFileInformationByHandle",BOOL,ptr,ptr);
            this.getExtendedInfo = bind("GetFileInformationByHandleEx",BOOL,ptr,c.int32_t,ptr,DWORD);
            this.readFile = bind("ReadFile",BOOL,ptr,ptr,DWORD,DWORD.ptr,ptr);
            this.setInfo = bind("SetFileInformationByHandle",BOOL,ptr,c.int32_t,ptr,DWORD);
            this.StandardInfo = c.StructType("FILE_STANDARD_INFO",[
                {allocation:c.int64_t},{length:c.int64_t},{links:DWORD},{pending:c.uint8_t},{directory:c.uint8_t}
            ]);
        } catch (error) {
            lib.close();
            throw error;
        }
    }

    close() { this.lib.close(); }

    unsafe() { return new Error("无法确认附件属于安全的本地 NTFS 路径。"); }

    checkVolume(root) {
        const fs = this.c.char16_t.array(32)();
        if (this.driveType(root) !== 3 || !this.volumeInfo(root,null,0,null,null,null,fs,fs.length)
            || fs.readString() !== "NTFS") throw this.unsafe();
    }

    attributes(path) {
        const bits = this.fileAttrs("\\\\?\\" + path);
        if (bits !== 0xffffffff) return bits;
        const error = this.c.winLastError;
        if (error === 2 || error === 3) return null;
        throw this.unsafe();
    }

    checkAttributes(bits) {
        // REPARSE_POINT, OFFLINE, RECALL_ON_OPEN and RECALL_ON_DATA_ACCESS
        if (bits & (0x400 | 0x1000 | 0x40000 | 0x400000)) throw this.unsafe();
    }

    open(path, exclusive = false) {
        // OPEN_EXISTING, OPEN_REPARSE_POINT and BACKUP_SEMANTICS (directories).
        // Exclusive data + delete access conflicts with existing readers/writers.
        const h = this.create("\\\\?\\" + path,exclusive ? 0x80010000 : 0x80,exclusive ? 0 : 7,
            null,3,0x02200000,null);
        const error = this.c.winLastError;
        if (this.c.cast(h,this.c.intptr_t).value.toString() !== "-1") return h;
        if (exclusive && [5,32,33,1224].includes(error)) return null;
        throw this.unsafe();
    }

    finalPath(h, requested) {
        const c = this.c;
        const size = this.getFinalName(h,null,0,0);
        if (!size || size > 32768) throw this.unsafe();
        const buf = c.char16_t.array(size)();
        const used = this.getFinalName(h,buf,size,0);
        if (!used || used >= size) throw this.unsafe();
        const dosPath = buf.readString();
        const final = dosPath.startsWith("\\\\?\\") && windowsLocalPath(dosPath.slice(4));
        if (!final || final.toUpperCase() !== requested.toUpperCase()) throw this.unsafe();
        return final;
    }

    canonical(input, requireDirectory = false) {
        const path = windowsLocalPath(input);
        if (!path) throw this.unsafe();
        const root = path.slice(0,3);
        this.checkVolume(root);
        const parts = path.length > 3 ? path.slice(3).split("\\") : [];
        let current = root, existing = null, i = 0;
        for (;;) {
            const bits = this.attributes(current);
            if (bits === null) {
                if (requireDirectory || !existing) throw this.unsafe();
                break;
            }
            this.checkAttributes(bits);
            if ((i < parts.length || requireDirectory) && !(bits & 0x10)) throw this.unsafe();
            existing = current;
            if (i === parts.length) break;
            current += (current.endsWith("\\") ? "" : "\\") + parts[i++];
        }
        const handle = this.open(existing);
        try {
            const final = this.finalPath(handle,existing);
            const flags = this.handleInfo(handle)[0];
            this.checkAttributes(flags);
            if ((existing !== path || requireDirectory) && !(flags & 0x10)) throw this.unsafe();
            return final + path.slice(existing.length);
        } finally { this.closeHandle(handle); }
    }

    underBase(base, path) {
        const root = this.canonical(base,true);
        const actual = this.canonical(path);
        // Compare final native casing exactly; NTFS can enable case-sensitive
        // directories. Never mistake a similarly named sibling for the root.
        const prefix = root.endsWith("\\") ? root : root + "\\";
        return actual === root || actual.startsWith(prefix) ? actual : null;
    }

    handleInfo(h) {
        // BY_HANDLE_FILE_INFORMATION is 13 DWORDs, including three FILETIMEs.
        const words = this.c.uint32_t.array(13)();
        if (!this.getInfo(h,words)) throw this.unsafe();
        return words;
    }

    readIdentity(h) {
        const words = this.handleInfo(h);
        this.checkAttributes(words[0]);
        const file = this.StandardInfo();
        if (!this.getExtendedInfo(h,1,file.address(),this.StandardInfo.size) || file.directory || file.pending
                || (words[0] & 0x10) || !file.links || file.links !== words[10]
                || !(words[11] || words[12])) throw this.unsafe();
        const size = Number(file.length.toString()), alloc = Number(file.allocation.toString());
        if (!Number.isSafeInteger(size) || !Number.isSafeInteger(alloc) || size < 0 || alloc < 0) throw this.unsafe();
        return {key:[words[7],words[11],words[12]].join(":"), nlink:file.links, size,
            allocatedBytes:words[0] & (0x200 | 0x800) ? 0 : alloc,
            mtime:words[6] + ":" + words[5], ctime:words[2] + ":" + words[1]};
    }

    identity(path) {
        const actual = this.canonical(path);
        const h = this.open(actual);
        try {
            this.finalPath(h,actual);
            return this.readIdentity(h);
        } finally { this.closeHandle(h); }
    }

    isOpen(path) {
        try {
            const actual = this.canonical(path), h = this.open(actual,true);
            if (!h) return true;
            try {
                this.finalPath(h,actual);
                return this.readIdentity(h).nlink !== 1;
            } finally { this.closeHandle(h); }
        } catch (_) { return true; }
    }

    async digestHandle(h, size) {
        const {classes,interfaces} = Components;
        const hash = classes["@mozilla.org/security/hash;1"].createInstance(interfaces.nsICryptoHash);
        hash.init(hash.SHA256);
        const data = new Uint8Array(1024 * 1024), read = this.c.uint32_t();
        let total = 0;
        for (;;) {
            if (!this.readFile(h,data,data.length,read.address(),null)) throw this.unsafe();
            const count = read.value;
            if (!count) break;
            if (count > data.length || (total += count) > size) throw this.unsafe();
            hash.update(data.subarray(0,count),count);
            if (total % (8 * data.length) === 0) await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
        }
        if (total !== size) throw this.unsafe();
        return Array.from(hash.finish(false), ch => ch.charCodeAt(0).toString(16).padStart(2,"0")).join("");
    }

    async removeHeld(path, expected, hash, canCommit = () => true) {
        if (!/\\\.zotero-baidu-hold-[a-z0-9]{24}$/i.test(path) || expected?.nlink !== 1 || !/^[a-f0-9]{64}$/.test(hash)) return false;
        try {
            const actual = this.canonical(path), h = this.open(actual,true);
            if (!h) return false;
            try {
                if (this.finalPath(h,actual) !== actual) return false;
                const current = this.readIdentity(h);
                if (current.key !== expected.key || current.nlink !== 1 || current.size !== expected.size
                        || current.mtime !== expected.mtime || await this.digestHandle(h,current.size) !== hash) return false;
                if (!canCommit() || this.readIdentity(h).nlink !== 1) return false;
                // FileDispositionInfo (4) sets deletion on this same exclusive
                // handle. Closing it commits the unlink without resolving a path.
                const flag = this.c.uint8_t(1);
                return !!this.setInfo(h,4,flag.address(),this.c.uint8_t.size);
            } finally { this.closeHandle(h); }
        } catch (_) { return false; }
    }
}
