/* Local macOS adapter for the official Baidu personal CLI. */
globalThis.BaiduArchiveBackend = class BaiduArchiveBackend {
    constructor() {
        this.binaryDigest = "470092e8eeae2cf232348c28b2e4da043510d7134fa41b6fdf521ab6d0917a8f";
        this.binarySize = 17996720;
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

    canonicalPath(path) {
        const file = Zotero.File.pathToFile(path);
        file.normalize();
        return file.path;
    }

    freeSpace(directory) {
        return Zotero.File.pathToFile(directory).diskSpaceAvailable;
    }

    async fileIdentity(path) {
        if (!(await this.stat(path))) return null;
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
        const messages = {
            missing: "未找到百度官方工具。请安装 bdpan 3.9.0 的 macOS Intel 版，然后重新检查。",
            unverified: "百度工具与本版支持的官方文件不一致。请选择原版 bdpan 3.9.0 的 macOS Intel 可执行文件。",
            architecture: "所选百度工具为 ARM64 版。此插件需要 bdpan 3.9.0 的 macOS Intel 版。",
            platform: "此版本支持 Intel 架构的 macOS Zotero。"
        };
        return Object.assign(new Error(messages[reason]), {code:"BAIDU_CLI_REQUIRED", reason});
    }

    checkCLIPlatform() {
        if (!Zotero.isMac || !Services.appinfo.XPCOMABI.startsWith("x86_64-")) throw this.cliError("platform");
    }

    getCLICandidates() {
        const home = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
        return [
            Services.prefs.getStringPref("extensions.baidu-archive.cliPath", ""),
            PathUtils.join(home, ".local", "bin", "bdpan"),
            "/usr/local/bin/bdpan"
        ].filter(path => path.startsWith("/"));
    }

    async inspectCLI(path) {
        try {
            const info = await this.stat(path);
            if (!info) return "missing";
            if (info.type !== "regular") return "unverified";
            if (info.size === this.binarySize && await this.sha256(path) === this.binaryDigest) return "verified";
            // Thin, little-endian Mach-O 64-bit header and CPU_TYPE_ARM64.
            const bytes = await IOUtils.read(path, {maxBytes:8});
            if (bytes.length === 8 && [0xcf,0xfa,0xed,0xfe,0x0c,0,0,1].every((byte,i) => bytes[i] === byte)) {
                return "architecture";
            }
        } catch (_) { /* Unreadable or replaced before verification. */ }
        return "unverified";
    }

    async setCLIPath(path) {
        this.checkCLIPlatform();
        if (typeof path !== "string" || !path.startsWith("/")) throw this.cliError("unverified");
        const reason = await this.inspectCLI(path);
        if (reason !== "verified") throw this.cliError(reason);
        Services.prefs.setStringPref("extensions.baidu-archive.cliPath", path);
    }

    async prepareCLI() {
        this.checkCLIPlatform();
        const folder = PathUtils.join(PathUtils.profileDir, "baidu-archive-runtime");
        const target = PathUtils.join(folder, "bdpan-3.9.0-" + this.binaryDigest.slice(0, 12));
        // Earlier builds populated this private cache from the XPI. A verified
        // copy can be reused without redistributing the vendor executable.
        if (await IOUtils.exists(folder) && Zotero.File.pathToFile(folder).isSymlink()) {
            throw this.cliError("unverified");
        }
        const cached = await this.stat(target);
        if (cached && (cached.type !== "regular" || Zotero.File.pathToFile(target).isSymlink())) {
            throw this.cliError("unverified");
        }
        if (cached && cached.size === this.binarySize && await this.sha256(target) === this.binaryDigest) {
            if (Number.isInteger(cached.permissions) && !(cached.permissions & 0o100)) await IOUtils.setPermissions(target,0o700);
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
                if (Zotero.File.pathToFile(scratch).isSymlink() || await this.sha256(scratch) !== this.binaryDigest) {
                    throw this.cliError("unverified");
                }
                await IOUtils.setPermissions(scratch, 0o700);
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
            const errno = String(reply?.error || "").match(/errno\s*[=:]\s*(-?\d+)/i);
            throw new Error("百度网盘操作失败（" + args[0] + "，" +
                (errno ? "errno " + errno[1] : "退出码 " + code) + "）");
        }
        return reply.data;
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
