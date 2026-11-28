/* The cloud holds immutable content-addressed copies. The profile ledger binds each
 * copy to a Zotero attachment; the existing item and its linked path never change. */
globalThis.BaiduArchiveCore = class BaiduArchiveCore {
    constructor({ Zotero, IOUtils, PathUtils, backend, openingItems }) {
        this.Z = Zotero;
        this.io = IOUtils;
        this.paths = PathUtils;
        this.backend = backend;
        this.openingItems = openingItems || new Set();
        this.folder = PathUtils.join(Zotero.Profile.dir, "baidu-attachment-archive");
        this.ledger = PathUtils.join(this.folder, "manifest.json");
        this.queue = Promise.resolve();
        this.revision = 0;
    }

    async init() {
        if (!this.initializing) {
            this.initializing = this._initialize().catch(error => {
                this.initializing = null;
                throw error;
            });
        }
        return this.initializing;
    }

    async _initialize() {
        await this.io.makeDirectory(this.folder, { ignoreExisting: true, permissions: 0o700 });
        if (await this.io.exists(this.ledger)) {
            this.state = await this.io.readJSON(this.ledger);
            if (this.state?.version !== 1 || !this.state.entries
                    || typeof this.state.entries !== "object" || Array.isArray(this.state.entries)) {
                throw new Error("附件归档记录格式异常，已停止文件操作。");
            }
        } else {
            this.state = { version: 1, entries: {}, pending: null };
        }
        this.state.permissions ||= {};
        await this._recover();
        if (Object.keys(this.state.entries).length) await this._reconcileMigration();
        this.baseObserver = this.Z.Prefs.registerObserver?.("baseAttachmentPath", () => {
            clearTimeout(this.baseTimer);
            this.baseTimer = setTimeout(() => this.reconcileMigration().catch(error => this.Z.logError(error)), 500);
        });
        // A process exit during transfer can leave only our own scratch copy.
        // It is never the sole copy of an evicted file.
        for (const child of await this.io.getChildren(this.folder)) {
            if (/^\.zotero-baidu-(upload|verify|restore)-[a-z0-9]{24}(?:\.part)?$/i.test(this.paths.filename(child))) {
                await this.io.remove(child, { ignoreAbsent: true });
            }
        }
        if (!this.observer) {
            this.observer = this.Z.Notifier.registerObserver(
                { notify: (event, type, ids) => this._onChanges(event, type, ids) },
                ["item", "collection", "collection-item"], "baidu-archive-state"
            );
        }
    }

    _onChanges(event, type, ids) {
        this.revision++;
        if (type !== "collection-item" || !["add", "remove"].includes(event)) return;
        const changed = new Set(ids.map(String));
        for (const edge of changed) this.passChanges?.add(edge);
        let dirty = false;
        for (const [id, permission] of Object.entries(this.state.permissions)) {
            const remaining = permission.edges.filter(edge => !changed.has(edge.split("|", 1)[0]));
            if (remaining.length === permission.edges.length) continue;
            if (remaining.length) permission.edges = remaining;
            else delete this.state.permissions[id];
            dirty = true;
        }
        // Don't block Zotero's commit notifier on a file operation which may
        // itself be waiting for that commit. Revocation takes effect in memory now.
        if (dirty) this.queue = this.queue.then(() => this._save()).catch(error => this.Z.logError(error));
    }

    async close() {
        if (this.baseObserver !== undefined) this.Z.Prefs.unregisterObserver(this.baseObserver);
        this.baseObserver = undefined;
        clearTimeout(this.baseTimer);
        await this.queue.catch(() => {});
        if (this.observer) this.Z.Notifier.unregisterObserver(this.observer);
        this.observer = null;
    }

    async _save() {
        await this.io.writeJSON(this.ledger, this.state, { tmpPath: this.ledger + ".tmp", flush: true });
        try { this.onLedgerSaved?.(); }
        catch (error) { this.Z.logError(error); }
    }

    _one(task) {
        const run = this.queue.then(async () => {
            await this.init();
            if (this.state.pending) await this._recover();
            return task();
        });
        // A failed upload or failed restore must not poison unrelated queue entries.
        this.queue = run.catch(() => {});
        return run;
    }

    _temp(directory, tag) {
        return this.paths.join(directory, ".zotero-baidu-" + tag + "-" + this.Z.Utilities.randomString(24));
    }

    _ref(item) { return item.libraryID + "/" + item.key; }

    async _refreshIndicators(items) {
        for (const item of items) {
            try { await item.fileExists?.(); }
            catch (error) { this.Z.logError(error); }
        }
    }

    _linked(item) {
        return !!item?.isAttachment?.() && item.libraryID === this.Z.Libraries.userLibraryID
            && item.attachmentLinkMode === this.Z.Attachments.LINK_MODE_LINKED_FILE;
    }

    _pdf(item) {
        return this._linked(item) && !item.deleted && /\.pdf$/i.test(item.attachmentPath || "");
    }

    // Zotero stores attachments: paths with forward slashes on all platforms.
    // Parse foreign absolute paths as metadata only; never pass them to local IO.
    _pathParts(path) {
        if (typeof path !== "string" || /[\0-\x1f]/.test(path)) return null;
        let kind, root, rest;
        if (/^[a-z]:[\\/]/i.test(path)) {
            kind = "drive"; root = path[0].toUpperCase() + ":"; rest = path.slice(3).replace(/\\/g, "/");
        } else if (/^(?:\\\\|\/\/)/.test(path)) {
            const segments = path.slice(2).replace(/\\/g, "/").split("/");
            const host = segments.shift(), share = segments.shift();
            if (!host || !share || /[.]/.test(host[0]) || /[<>:"|?*]/.test(host + share) || share === ".." || share === ".") return null;
            kind = "unc"; root = "//" + host.toLowerCase() + "/" + share; rest = segments.join("/");
        } else if (path.startsWith("/")) {
            kind = "posix"; root = "/"; rest = path.slice(1);
        } else return null;
        if (rest.endsWith("/")) rest = rest.slice(0, -1);
        const parts = rest ? rest.split("/") : [];
        if (parts.some(part => !part || part === "." || part === "..")) return null;
        if (kind !== "posix" && parts.some(part => /[<>:"|?*]|[. ]$/.test(part) ||
                /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) return null;
        return {kind,root,parts};
    }

    nativeAbsolute(path) {
        return this._pathParts(path)?.kind === (this.Z.isWin ? "drive" : "posix");
    }

    resolveStoredPath(source) {
        if (this.nativeAbsolute(source)) return source;
        if (typeof source !== "string" || !source.startsWith("attachments:") ||
                !this.validRelativePDF(source.slice(12))) return null;
        const path = this.Z.Attachments.resolveRelativePath(source);
        return this.nativeAbsolute(path) ? path : null;
    }

    async displayPath(source, slot) {
        const path = this.resolveStoredPath(source);
        if (!path) return null;
        // Most POSIX paths already use the ledger spelling; only an alias needs
        // canonicalization. Windows reads also check for mapped drives and links.
        if (!this.Z.isWin && (!slot || slot === path)) return path;
        return await this._safePath(path) || (this.Z.isWin ? null : path);
    }

    _source(item) {
        const source = item.attachmentPath;
        if (!(typeof source === "string" && source.startsWith("attachments:") &&
              this._validRelative(source.slice(12))) && !this.nativeAbsolute(source)) return null;
        const path = item.getFilePath();
        return this.nativeAbsolute(path) ? path : null;
    }

    _base() {
        const configured = this.Z.Prefs.get("baseAttachmentPath");
        if (!this.nativeAbsolute(configured)) return null;
        return this.Z.isWin ? this.backend.safeWindowsPath(configured, configured) : this.backend.canonicalPath(configured);
    }

    _fold(path) { return path.normalize("NFC").toLowerCase(); }

    _relativeUnder(base, path) {
        const root = this._pathParts(base), file = this._pathParts(path);
        // Drive-letter case is immaterial, but Windows can enable per-directory
        // case sensitivity. A case-folded path prefix cannot authorize an unlink.
        if (!root || !file || root.kind !== file.kind || root.root !== file.root ||
                file.parts.length <= root.parts.length || root.parts.some((p,i) => p !== file.parts[i])) return null;
        return file.parts.slice(root.parts.length).join("/");
    }

    _under(base, path) { return this._relativeUnder(base, path) !== null; }

    _validRelative(relative) {
        return typeof relative === "string" && !/^[a-z]:/i.test(relative) && !/[\\\0-\x1f]/.test(relative)
            && relative.split("/").every(part => part && part !== "." && part !== "..");
    }

    validRelativePDF(relative) { return this._validRelative(relative) && /\.pdf$/i.test(relative); }

    relativePDFPath(base, path) {
        const relative = this._relativeUnder(base, path);
        return this.validRelativePDF(relative) ? relative : null;
    }

    async safeDestination(relative) {
        if (!this.validRelativePDF(relative)) return null;
        const base = await this._base();
        return base ? this._safePath(this.paths.join(base, ...relative.split("/"))) : null;
    }

    _portableRelative(entry, oldBase) {
        const source = entry.source;
        if (typeof source !== "string") return null;
        const isRelative = source.startsWith("attachments:");
        const relative = entry.relativePath ?? (isRelative ? source.slice(12) : this.relativePDFPath(entry.basePath || oldBase, source));
        if (!this.validRelativePDF(relative)) return null;
        const suffix = "/" + relative;
        const endsWithRelative = p => {
            const a = this._pathParts(p);
            return !!a && ("/" + a.parts.join("/")).endsWith(suffix);
        };
        if (isRelative ? source.slice(12) !== relative : !endsWithRelative(source)) return null;
        if (entry.slot && (!endsWithRelative(entry.slot) ||
            (entry.basePath && this.relativePDFPath(entry.basePath, entry.slot) !== relative))) return null;
        return relative;
    }

    reconcileMigration(previousBase) {
        return this._one(() => this._reconcileMigration(previousBase));
    }

    async _reconcileMigration(previousBase) {
        const result = {updated:0, relinked:0, keptLocal:0, conflicts:[], unresolved:[]};
        const configured = this.Z.Prefs.get("baseAttachmentPath");
        if (!this.nativeAbsolute(configured)) return result;
        if (!this.Z.isWin && !await this.io.exists(configured)) return result;
        const base = await this._base();
        if (!base) return result;
        const oldBase = previousBase || this.state.basePath || base;
        const lib = this.Z.Libraries.userLibraryID;
        const changedIDs = [];
        for (const [ref, entry] of Object.entries(this.state.entries)) {
            if (!ref.startsWith(lib + "/") || !this._hasMapping(entry)) continue;
            const relative = this._portableRelative(entry, oldBase);
            if (!relative) { result.unresolved.push(ref); continue; }
            const dest = this.paths.join(base, ...relative.split("/"));
            const moved = (entry.basePath || oldBase) !== base || (entry.slot && entry.slot !== dest) ||
                (!entry.basePath && this._pathParts(entry.source) && entry.source !== dest);
            if (!moved && entry.basePath === base && entry.relativePath === relative) continue;
            if (moved && !entry.basePath) {
                // Remember the previous base even if the new destination is
                // occupied. A later verification can still resolve the old source.
                const oldSlot = entry.slot?.replace(/\\/g, "/");
                const prefix = oldSlot?.slice(0, -(relative.length + 1));
                entry.basePath = oldSlot ? (prefix?.endsWith(":") ? prefix + "/" : prefix || "/") : oldBase;
                entry.relativePath = relative;
                this.migrationDirty = true;
            }
            const item = await this.Z.Items.getByLibraryAndKeyAsync(lib, ref.slice(String(lib).length + 1));
            if (!this._pdf(item) || await this._safePath(dest) !== dest ||
                (item.parentID && (await this.Z.Items.getAsync(item.parentID))?.deleted)) {
                result.unresolved.push(ref); continue;
            }
            const originalSource = item.attachmentPath;
            const currentPath = this._source(item);
            // Zotero may already have converted the source to its new absolute
            // or relative representation. Never follow an unrelated relink.
            if (originalSource !== entry.source && originalSource !== dest && originalSource !== "attachments:" + relative) {
                result.unresolved.push(ref); continue;
            }
            const nativeRelink = await this._safePath(currentPath) !== dest;
            if (nativeRelink && (!moved || !this._pathParts(entry.source) || originalSource !== entry.source ||
                (currentPath && currentPath !== entry.source))) {
                result.unresolved.push(ref); continue;
            }
            // On Windows an existing drive-letter path can refer to a mapped
            // drive. Ask the platform validator before probing any old file.
            let oldLocal = null;
            if (nativeRelink && currentPath && this.nativeAbsolute(currentPath)) {
                oldLocal = this.Z.isWin ? await this.backend.safeWindowsPath(entry.basePath || oldBase, currentPath) : currentPath;
            }
            if (oldLocal && await this.io.exists(oldLocal) &&
                (!await this.io.exists(dest) || (await this.backend.stat(oldLocal))?.size !== entry.size ||
                 await this.backend.sha256(oldLocal) !== entry.sha256)) {
                result.unresolved.push(ref); continue;
            }
            let materialized = false;
            if (moved && await this.io.exists(dest)) {
                // A migrated local copy may carry any timestamp. Establish its
                // identity from bytes before changing a link or eviction history.
                const size = (await this.backend.stat(dest))?.size;
                if (size !== entry.size || await this.backend.sha256(dest) !== entry.sha256) {
                    result.conflicts.push(ref); continue;
                }
                materialized = entry.archived === true;
            }
            if (await this._base() !== base || await this._safePath(dest) !== dest ||
                item.attachmentPath !== originalSource) throw new Error("迁移期间附件路径发生了变化，请重新核对。");
            if (nativeRelink) {
                // Journal the verified old root before updating the native link.
                // A restart between these writes can safely finish either representation.
                if (this.migrationDirty) await this._save();
                try {
                    item.attachmentPath = dest;
                    if (await this._safePath(this._source(item)) !== dest) throw new Error("Zotero 未能解析迁移后的附件路径。");
                    await item.saveTx({skipDateModifiedUpdate:true});
                } catch (error) {
                    item.attachmentPath = originalSource;
                    throw error;
                }
                result.relinked++;
            }
            if (moved) {
                // Old permissions authorize a particular physical location and
                // collection membership. Require current consent at the new root.
                delete this.state.permissions[ref];
                if (entry.slot || materialized) entry.slot = dest;
                if (materialized) {
                    entry.archived = false;
                    entry.wasArchived = true;
                    result.keptLocal++;
                }
            }
            entry.source = item.attachmentPath;
            entry.basePath = base;
            entry.relativePath = relative;
            changedIDs.push(item.id);
            result.updated++;
            this.migrationDirty = true;
        }
        if (this.state.basePath !== base) { this.state.basePath = base; this.migrationDirty = true; }
        if (this.migrationDirty) {
            await this._save();
            this.migrationDirty = false;
        }
        if (changedIDs.length) {
            await this.Z.Notifier.trigger?.("refresh", "item", changedIDs);
        }
        return result;
    }

    async _safePath(path) {
        const base = await this._base();
        if (!base || !this.nativeAbsolute(path)) return null;
        if (this.Z.isWin) {
            if (!this._under(base,path)) return null;
            return this.backend.safeWindowsPath(base,path);
        }
        const leaf = this.Z.File.pathToFile(path);
        if (leaf.exists() && leaf.isSymlink()) return null;
        // Reject a dangling symlink at the destination even though exists() may
        // follow it and report false. On macOS nsIFile.isSymlink uses lstat.
        if (!leaf.exists()) {
            try { if (leaf.isSymlink()) return null; } catch (_) { /* absent entry */ }
        }
        const missing = [];
        let parent = this.paths.parent(path);
        while (!(await this.io.exists(parent))) {
            const part = this.Z.File.pathToFile(parent);
            try { if (part.isSymlink()) return null; } catch (_) { /* absent directory */ }
            missing.unshift(this.paths.filename(parent));
            const next = this.paths.parent(parent);
            if (!next || next === parent) return null;
            parent = next;
        }
        let resolved = await this.backend.canonicalPath(parent);
        for (const name of missing) resolved = this.paths.join(resolved, name);
        resolved = this.paths.join(resolved, this.paths.filename(path));
        return this._under(base, resolved) ? resolved : null;
    }

    async _recover() {
        const tx = this.state.pending;
        if (!tx) return;
        const { path, held } = tx;
        const restoring = tx.kind === "restore";
        const pattern = restoring ? /^\.zotero-baidu-publish-[a-z0-9]{24}$/i : /^\.zotero-baidu-hold-[a-z0-9]{24}$/i;
        if (!this.nativeAbsolute(path) || !this.nativeAbsolute(held) ||
                this.paths.parent(held) !== this.paths.parent(path)
                || !pattern.test(this.paths.filename(held))
                || !(await this._safePath(path)) || !(await this._safePath(held))) {
            throw new Error("归档暂存文件位置已改变，无法安全恢复。请保留文件并检查归档记录。");
        }
        if (await this.io.exists(held)) {
            if (restoring && (await this.io.exists(path) || await this.backend.sha256(held) !== tx.sha256)) {
                // A partial restore is scratch; the verified archive remains online.
                await this.io.remove(held);
            } else if (await this.io.exists(path)) {
                throw new Error("原位置已有另一份文件，已保留两个版本：" + path + "、" + held);
            } else {
                await this.io.move(held, path, { noOverwrite: true });
            }
        }
        const published = restoring && await this.io.exists(path);
        const occupied = published && await this.backend.sha256(path) !== tx.sha256;
        if (published && !occupied) {
            // A user explicitly brought this physical file back into use.
            for (const [key, permission] of Object.entries(this.state.permissions)) {
                if (permission.path === path) delete this.state.permissions[key];
            }
            for (const [key, entry] of Object.entries(this.state.entries)) {
                if ((entry.slot === path || key === tx.ref) && entry.sha256 === tx.sha256) {
                    entry.archived = false;
                    entry.wasArchived = true;
                    entry.slot = path;
                }
            }
        } else if (!restoring && tx.previous) {
            // Mark history only after the original was actually evicted. A crash
            // or refusal after staging must not turn a first-time local PDF into
            // a candidate for a later "restored files only" operation.
            const released = !(await this.io.exists(path));
            for (const old of tx.previous) {
                const entry = this.state.entries[old.ref];
                if (released) entry.wasArchived = true;
                else {
                    entry.archived = old.archived;
                    entry.slot = old.slot;
                    entry.wasArchived = old.wasArchived;
                }
            }
        }
        this.state.pending = null;
        await this._save();
        if (occupied) throw this._occupiedPath(path);
    }

    _record(item) {
        const entry = this.state.entries[this._ref(item)];
        return entry?.source === item.attachmentPath ? entry : null;
    }

    _hasMapping(entry) {
        return !!entry && /^[a-f0-9]{64}$/.test(entry.sha256) && Number.isSafeInteger(entry.size)
            && entry.size >= 0 && entry.remotePath === this.backend.pathForDigest(entry.sha256);
    }

    _occupiedPath(path) {
        return new Error("附件原路径被另一份文件占用。请先用 Attanger 或 Zotero 把占位文件移到其他位置，再打开归档附件。归档和本地文件均已保留：" + path);
    }

    _checkArchivedBytes(item, path, size, sha256) {
        // Attanger can relink the same attachment key after another file fills an
        // evicted slot. The original byte identity survives such a path change.
        const record = this.state.entries[this._ref(item)];
        if (record?.archived && (!this._hasMapping(record) || record.size !== size || record.sha256 !== sha256)) {
            if (record.source !== item.attachmentPath) {
                throw new Error("附件链接已改变，当前文件与此附件原先归档的 PDF 不符。已保留云端原件和当前文件，请核对附件链接：" + path);
            }
            throw this._occupiedPath(path);
        }
    }

    _wasArchived(entry, path) {
        // 0.1.0 kept the absolute eviction slot after a confirmed restore.
        return this._hasMapping(entry) && entry.slot === path
            && (entry.wasArchived === true || (entry.wasArchived === undefined && entry.archived === false));
    }

    _hasRestoreHistory(entry) {
        return entry?.archived === false && !!entry.slot && this._wasArchived(entry, entry.slot);
    }

    _progress(onProgress, result = {}) {
        if (typeof onProgress !== "function") return null;
        const logError = error => this.Z.logError?.(error);
        return {
            fileName: "", index: 0, total: 0, stage: "", restored: 0,
            emit(stage, bytes = null, totalBytes = null) {
                this.stage = stage;
                const { archived = 0, alreadyArchived = 0, shared = 0, skipped = 0, bytes: releasedBytes = 0, errors = [] } = result;
                const failed = errors.length;
                const failedFiles = result.failedFiles ?? failed;
                const snapshot = {
                    stage, fileName: this.fileName, index: this.index, total: this.total,
                    completed: archived + alreadyArchived + shared + skipped + failedFiles + this.restored,
                    archived, alreadyArchived, shared, skipped, failed, archivedBytes: result.archivedBytes,
                    releasedBytes, bytes, totalBytes
                };
                // Progress is advisory. A detached or failing window cannot affect any file operation.
                try { Promise.resolve(onProgress(snapshot)).catch(logError); }
                catch (error) { logError(error); }
            },
            transfer(stage, size) {
                const index = this.index;
                this.emit(stage, null, size);
                return ({ bytes, total } = {}) => {
                    if (this.index !== index || this.stage !== stage) return;
                    const received = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
                    this.emit(stage, received, Number.isSafeInteger(total) && total > 0 ? total : size);
                };
            }
        };
    }

    async _copyFromCloud(record, dest, progress, stage) {
        if (!/^[0-9a-f]{64}$/.test(record.sha256) || !Number.isSafeInteger(record.size)
                || record.size < 0 || !record.remotePath) throw new Error("归档记录缺少有效校验信息。");
        await this.backend.download(record.remotePath, dest, progress?.transfer(stage, record.size));
        progress?.emit("hash");
        const stat = await this.backend.stat(dest);
        if (stat?.size !== record.size || await this.backend.sha256(dest) !== record.sha256) {
            throw new Error("云端下载内容校验失败，已保留本地原件。");
        }
    }

    _validCloudObject(a) {
        return !!a && typeof a.id === "string" && /^[1-9]\d*$/.test(a.id)
            && typeof a.md5 === "string" && /^[a-zA-Z0-9]{32}$/.test(a.md5)
            && typeof a.ctime === "string" && !!a.ctime && typeof a.mtime === "string" && !!a.mtime
            && Number.isSafeInteger(a.size) && a.size > 0;
    }

    _sameCloudObject(a, b, size) {
        // Baidu's "md5" is a case-sensitive opaque server value (sometimes
        // non-hex). Compare only to a version bound to a SHA-256 readback.
        return this._validCloudObject(a) && this._validCloudObject(b) && a.size === size
            && ["id", "md5", "size", "ctime", "mtime"].every(field => a[field] === b[field]);
    }

    async _cloudIdentity(path) {
        // Listing is optional for the personal CLI. A missing or unavailable
        // observation selects a fresh full-content readback, never an offline release.
        try {
            const identity = await this.backend.cloudIdentity(path);
            return this._validCloudObject(identity) ? identity : null;
        }
        catch (_) { return null; }
    }

    async _verify(record, progress) {
        const check = this._temp(this.folder, "verify");
        try {
            const before = await this._cloudIdentity(record.remotePath);
            await this._copyFromCloud(record, check, progress, "verify");
            const after = await this._cloudIdentity(record.remotePath);
            if (before && after && !this._sameCloudObject(before, after, record.size)) {
                throw new Error("云端文件版本在完整校验期间发生变化，已保留本地文件。");
            }
            return this._sameCloudObject(before, after, record.size) ? after : null;
        } finally {
            await this.io.remove(check, { ignoreAbsent: true });
        }
    }

    async _backup(items, path, reverify, progress, { relinkOnly = false, retry = false } = {}) {
        const sources = new Map(items.map(item => [this._ref(item), item.attachmentPath]));
        const size = (await this.backend.stat(path))?.size;
        if (size === undefined) return null;
        progress?.emit("hash");
        const sha256 = await this.backend.sha256(path);
        for (const item of items) this._checkArchivedBytes(item, path, size, sha256);
        // Attanger's linked-file rename and move retain the Zotero attachment key.
        // A new path may reuse its own verified cloud object only after matching
        // the entire local PDF. A different attachment cannot inherit its history.
        const matching = items.map(item => this.state.entries[this._ref(item)])
            .filter(record => this._hasMapping(record) && record.size === size && record.sha256 === sha256);
        const existing = matching[0];
        if (relinkOnly && !existing) return null;
        let result = existing;
        let verification = null;
        let upload = !existing;
        if (retry) {
            // An earlier upload may have committed the exact object even though its response failed.
            // A denied/incomplete listing is never permission to write over a remote object.
            const remotePath = this.backend.pathForDigest(sha256);
            let presence;
            try { presence = await this.backend.remotePresence(remotePath); }
            catch (error) {
                if (error.code === "BAIDU_AUTH_REQUIRED" || error.code === "BAIDU_CLI_REQUIRED") throw error;
                presence = "unknown";
            }
            upload = presence === "missing";
            if (!upload && !existing) {
                result = {remotePath, size, sha256};
                result.cloudObject = await this._verify(result, progress);
                verification = "full";
            }
        }
        if (upload) {
            const snapshot = this._temp(this.folder, "upload");
            try {
                await this.io.copy(path, snapshot, { noOverwrite: true });
                if (await this.backend.sha256(snapshot) !== sha256) {
                    throw new Error("附件在备份时有变更，已保留本地文件。");
                }
                const remotePath = await this.backend.upload(snapshot, this.backend.pathForDigest(sha256),
                    progress?.transfer("upload", size));
                result = { remotePath, size, sha256 };
                progress?.emit("check");
                result.cloudObject = await this._verify(result, progress);
                verification = "full";
            } finally {
                await this.io.remove(snapshot, { ignoreAbsent: true });
            }
        } else if (reverify && existing) {
            progress?.emit("check");
            const now = existing.cloudObject && await this._cloudIdentity(existing.remotePath);
            if (this._sameCloudObject(existing.cloudObject, now, size)) {
                verification = "version";
            } else {
                // Keep the new proof (or explicitly clear an obsolete one).
                result = { ...existing, cloudObject: await this._verify(existing, progress) };
                verification = "full";
            }
        }
        if (await this.backend.sha256(path) !== sha256) {
            throw new Error("上传期间附件已有新的本地修改，已保留文件。");
        }
        for (const item of items) {
            if (await this._safePath(this._source(item)) !== path) {
                throw new Error("上传期间附件的链接或记录已改变，已保留文件。");
            }
        }
        if (items.some(item => !this._pdf(item) || item.attachmentPath !== sources.get(this._ref(item)))) {
            throw new Error("备份期间附件的链接或记录已改变，已保留文件。");
        }
        const basePath = await this._base();
        const relativePath = this.relativePDFPath(basePath, path);
        if (!relativePath) throw new Error("附件已离开本次备份的基目录。");
        const previousEntries = new Map();
        let relinked = false;
        for (const item of items) {
            const key = this._ref(item);
            const previous = this.state.entries[key];
            const moved = previous && previous.source !== item.attachmentPath;
            const sameBytes = matching.includes(previous);
            if (relinkOnly && (!moved || !sameBytes)) continue;
            const old = moved ? null : previous;
            const keepHistory = moved && sameBytes && (this._hasRestoreHistory(previous)
                || (previous.archived === true && previous.wasArchived === true));
            const cloudObject = result.cloudObject || null;
            if (old?.sha256 !== sha256 || old.remotePath !== result.remotePath
                    || old.basePath !== basePath || old.relativePath !== relativePath
                    || JSON.stringify(old.cloudObject || null) !== JSON.stringify(cloudObject)) {
                previousEntries.set(key, previous);
                this.state.entries[key] = { slot:keepHistory ? path : old?.slot, wasArchived:keepHistory || old?.wasArchived,
                    source: item.attachmentPath, basePath, relativePath, size, sha256,
                    remotePath: result.remotePath, cloudObject, archived: old?.archived || false };
                if (moved) {
                    delete this.state.permissions[key];
                    relinked ||= sameBytes;
                }
            }
        }
        if (previousEntries.size) {
            try { await this._save(); }
            catch (error) {
                // Allow a queued retry to publish the mapping again. Never
                // re-grant permissions for the old path during rollback.
                for (const [key, previous] of previousEntries) {
                    if (previous) this.state.entries[key] = previous;
                    else delete this.state.entries[key];
                }
                throw error;
            }
        }
        return { sha256, size, remotePath: result.remotePath, verification,
            status: relinked ? "relinked" : existing ? "unchanged" : "uploaded" };
    }

    backupItem(item) {
        if (!this._pdf(item)) return Promise.resolve({ status: "skipped" });
        return this._one(async () => {
            const path = await this._safePath(this._source(item));
            if (!path || !(await this.io.exists(path))) return { status: "skipped" };
            return (await this._backup([item], path, false)) || { status: "skipped" };
        });
    }

    async ensureLocal(item, onProgress) {
        if (!this._pdf(item)) return false;
        await this.init();
        const key = this._ref(item);
        if (!this.state.pending) {
            const entry = this.state.entries[key];
            if (!entry?.archived) return false;
        }
        return this._one(async () => {
            const record = this.state.entries[key];
            if (!record?.archived) return false;
            const source = item.attachmentPath;
            const dest = await this._safePath(this._source(item));
            if (!dest) throw new Error("附件路径已离开配置的附件基目录，无法安全还原。");
            if (await this.io.exists(dest)) {
                const size = (await this.backend.stat(dest))?.size;
                const sha256 = await this.backend.sha256(dest);
                if (await this._safePath(this._source(item)) !== dest || item.attachmentPath !== source
                        || this.state.entries[key] !== record) {
                    throw new Error("检查期间附件的链接已改变，请重新打开。");
                }
                this._checkArchivedBytes(item, dest, size, sha256);
                return false;
            }
            if (record.source !== source) {
                throw new Error("仅云端附件的链接已改变，新位置没有可核对的 PDF。原归档记录仍保留，请核对附件链接。");
            }
            // Download into the private profile, not into the synchronized folder.
            const check = this._temp(this.folder, "restore");
            const parent = this.paths.parent(dest);
            const publish = this._temp(parent, "publish");
            const progress = this._progress(onProgress);
            if (progress) {
                progress.index = progress.total = 1;
                progress.fileName = this.paths.filename(dest);
            }
            try {
                await this._copyFromCloud(record, check, progress, "restore");
                progress?.emit("publish");
                await this.io.makeDirectory(parent, { createAncestors: true, ignoreExisting: true });
                if (await this._safePath(this._source(item)) !== dest || item.attachmentPath !== source) {
                    throw new Error("附件路径在下载期间已改变。");
                }
                this.state.pending = { kind: "restore", path: dest, held: publish, sha256: record.sha256,
                    ref: this._ref(item) };
                await this._save();
                await this.io.copy(check, publish, { noOverwrite: true });
                await this.io.move(publish, dest, { noOverwrite: true });
                await this._refreshIndicators([item]);
            } finally {
                try { await this._recover(); }
                finally { await this.io.remove(check, { ignoreAbsent: true }); }
            }
            if (progress) {
                progress.restored = 1;
                progress.emit("done");
            }
            return true;
        });
    }

    async _inventory(collection) {
        const revision = this.revision;
        const changes = await this.Z.DB.valueQueryAsync("SELECT total_changes()");
        const tree = await this.Z.DB.queryAsync(
            'SELECT c.collectionID, c.key, c.parentCollectionID, EXISTS (SELECT 1 FROM deletedCollections d ' +
            'WHERE d.collectionID=c.collectionID) AS trashed FROM collections c WHERE c.libraryID=?',
            [collection.libraryID]);
        const children = new Map();
        for (const node of tree) {
            if (node.trashed) continue;
            const parent = node.parentCollectionID;
            if (!children.has(parent)) children.set(parent, []);
            children.get(parent).push(node);
        }
        const live = new Set();
        const subtree = new Set();
        const ancestry = new Map();
        const visit = (node, selected, route) => {
            const id = node.collectionID;
            if (live.has(id)) return;
            live.add(id);
            route = route + "/" + node.key;
            ancestry.set(id, route);
            selected ||= id === collection.id;
            if (selected) subtree.add(id);
            for (const child of children.get(id) || []) visit(child, selected, route);
        };
        for (const node of children.get(null) || []) visit(node, false, "");
        const assignments = await this.Z.DB.queryAsync(
            'SELECT ci.itemID, ci.collectionID FROM collectionItems ci JOIN collections c USING (collectionID) ' +
            'WHERE c.libraryID=?', [collection.libraryID]);
        const membership = new Map();
        for (const { itemID, collectionID } of assignments) {
            if (!live.has(collectionID)) continue;
            if (!membership.has(itemID)) membership.set(itemID, []);
            const id = collectionID + "-" + itemID; // Zotero Notifier's collection-item identifier
            membership.get(itemID).push({ id, stamp: id + "|" + ancestry.get(collectionID), target: subtree.has(collectionID) });
        }
        const rows = await this.Z.DB.queryAsync(
            'SELECT a.itemID, COALESCE(a.parentItemID, a.itemID) AS owner, ' +
            'EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID IN (a.itemID,a.parentItemID)) AS trashed ' +
            'FROM itemAttachments a JOIN items i USING (itemID) WHERE a.linkMode=? AND i.libraryID=?',
            [this.Z.Attachments.LINK_MODE_LINKED_FILE, collection.libraryID]);
        const ids = rows.map(row => row.itemID);
        const libraryItems = ids.length ? await this.Z.Items.getAsync(ids) : [];
        const byID = new Map(libraryItems.map(item => [item.id, item]));
        const groups = new Map(), targetKeys = new Set();
        for (const row of rows) {
            const item = byID.get(row.itemID);
            if (!item) throw new Error("附件清单在读取期间发生变化。");
            const assigned = [...(membership.get(row.owner) || [])];
            if (row.owner !== item.id) assigned.push(...(membership.get(item.id) || []));
            const eligible = !row.trashed && this._pdf(item);
            const isTarget = eligible && assigned.some(edge => edge.target);
            if (isTarget) targetKeys.add(item.key);
            const path = this._source(item);
            if (!path) continue;
            let canonical;
            try {
                canonical = this.Z.isWin ? await this._safePath(path) || path : await this.backend.canonicalPath(path);
            } catch (_) {
                // Missing paths still participate in the plan; they are never
                // released. Canonicalize the parent where possible.
                canonical = await this._safePath(path) || path;
            }
            const key = this._fold(canonical);
            let group = groups.get(key);
            if (!group) {
                group = { key, path, items: [], refs: [], target: false, outside: false, blocked: false };
                groups.set(key, group);
            }
            group.items.push(item);
            group.target ||= isTarget;
            group.blocked ||= !eligible || !assigned.length || path !== group.path;
            group.outside ||= assigned.some(edge => !edge.target);
            group.refs.push({ key: this._ref(item), source: item.attachmentPath, owner: row.owner, target: isTarget, edges: assigned });
        }
        return { groups, revision, changes, targetKeys, collectionLive: subtree.has(collection.id) };
    }

    _intent(group) {
        return new Map(group.refs.map(ref => [ref.key, { source: ref.source, owner: ref.owner,
            edges: new Set(ref.edges.filter(edge => edge.target).map(edge => edge.stamp)) }]));
    }

    _requested(ref, edge, intent) {
        const request = intent.get(ref.key);
        return edge.target && !this.passChanges?.has(edge.id) && request?.source === ref.source
            && request.owner === ref.owner && request.edges.has(edge.stamp);
    }

    _permission(ref, path, hash) {
        const permission = this.state.permissions[ref.key];
        return permission && hash && permission.hash === hash && permission.path === path
            && permission.source === ref.source && permission.owner === ref.owner ? permission : null;
    }

    _eligible(group, intent, path, hash) {
        if (!group?.target || group.blocked) return false;
        return group.refs.every(ref => {
            const permission = this._permission(ref, path, hash);
            return ref.edges.every(edge => this._requested(ref, edge, intent) || permission?.edges.includes(edge.stamp));
        });
    }

    async _remember(group, intent, path, hash) {
        let changed = false;
        for (const ref of group.refs) {
            const requested = ref.edges.filter(edge => this._requested(ref, edge, intent)).map(edge => edge.stamp);
            if (!requested.length) continue;
            const old = this._permission(ref, path, hash);
            const edges = [...new Set([...(old?.edges || []), ...requested])];
            if (old && old.edges.length === edges.length) continue;
            this.state.permissions[ref.key] = { path, hash, source: ref.source, owner: ref.owner, edges };
            changed = true;
        }
        if (changed) await this._save();
    }

    _open(items) {
        const ids = new Set(items.map(item => item.id));
        if (items.some(item => this.openingItems.has(item.id))) return true;
        return (this.Z.Reader?._readers || []).some(reader => ids.has(reader.itemID));
    }

    async _unchanged(path, identity, data) {
        const current = await this.backend.fileIdentity(path);
        return !!current && current.nlink === 1 && current.key === identity.key
            && current.size === data.size && await this.backend.sha256(path) === data.sha256;
    }

    async _release(group, isEligible, progress, shouldStop, retry) {
        const path = await this._safePath(group.path);
        if (!path || !(await this.io.exists(path)) || this._open(group.items)) return { status: "skipped" };
        const identity = await this.backend.fileIdentity(path);
        if (!identity || identity.nlink !== 1 || await this.backend.isOpen(path)) return { status: "skipped" };
        const record = await this._backup(group.items, path, true, progress, {retry});
        if (!record || !(await this._unchanged(path, identity, record))) return { status: "skipped" };
        if (!await isEligible(false, record.sha256)) return { status: "shared" };
        if (this._open(group.items)) return { status: "skipped" };
        if (await this._safePath(group.path) !== path || await this.backend.isOpen(path)) return { status: "skipped" };
        progress?.emit("release");
        const parent = this.paths.parent(path);
        const held = this._temp(parent, "hold");
        const previous = [];
        for (const item of group.items) {
            const entry = this.state.entries[this._ref(item)];
            previous.push({ ref:this._ref(item), archived:entry.archived, slot:entry.slot, wasArchived:entry.wasArchived });
            entry.wasArchived = this._wasArchived(entry, path);
            entry.archived = true;
            entry.slot = path;
        }
        // Persist recovery information before ever changing a local PDF's path.
        this.state.pending = { path, held, previous };
        await this._save();
        try {
            await this.io.move(path, held, { noOverwrite: true });
            if (!(await this._unchanged(held, identity, record)) || await this.io.exists(path)
                    || this._open(group.items) || await this.backend.isOpen(held)) return { status: "skipped" };
            // Users may change memberships while the remote readback is running.
            // Serialize the final eligibility check and unlink with Zotero DB writers.
            const released = await this.Z.DB.executeTransaction(async () => {
                if (!await isEligible(true, record.sha256)) return { status: "shared" };
                if (this._open(group.items)) return { status: "skipped" };
                const before = await this.backend.freeSpace(parent);
                if (shouldStop()) return { status: "stopped" };
                if (this.Z.isWin) {
                    const canFinish = () => !shouldStop() && !this._open(group.items);
                    if (!await this.backend.removeHeldWindows(held, identity, record.sha256, canFinish)) {
                        return {status:shouldStop() ? "stopped" : "skipped"};
                    }
                } else {
                    await this.io.remove(held);
                }
                const after = await this.backend.freeSpace(parent);
                return { status: "archived", bytes: identity.allocatedBytes, observedFreeBytes: after - before,
                    size: record.size, sha256: record.sha256, verification: record.verification };
            });
            if (released.status === "archived") await this._refreshIndicators(group.items);
            return released;
        } finally {
            // If unlink didn't complete (including failure or a changed version),
            // return the quarantined original to the same path. Never overwrite.
            await this._recover();
        }
    }

    _isMappedCloudGroup(group, path) {
        return group.items.every((item, i) => {
            if (!group.refs[i].target) return true;
            const record = this._record(item);
            return record?.archived === true && (!record.slot || record.slot === path) && this._hasMapping(record);
        });
    }

    async collectionDetails(collection) {
        await this.init();
        if (!collection || collection.libraryID !== this.Z.Libraries.userLibraryID || collection.deleted) {
            throw new Error("请选择个人文献库中的普通分类。");
        }
        const inventory = await this._inventory(collection);
        const files = [];
        for (const group of inventory.groups.values()) {
            if (!group.target) continue;
            const path = await this._safePath(group.path);
            let status = "outside", shared = false;
            if (path) {
                const present = await this.io.exists(path);
                if (present) {
                    // This view does not hash local files to evaluate previous permissions.
                    shared = group.outside || group.blocked;
                    const restored = group.items.some((item, i) => group.refs[i].target && this._wasArchived(this._record(item), path));
                    status = restored ? "restored" : shared ? "shared" : "local";
                } else {
                    status = this._isMappedCloudGroup(group, path) ? "cloud" : "missing";
                }
            }
            files.push({ fileName: this.paths.filename(group.path), status, shared });
        }
        return { files };
    }

    archiveCollection(collection, onProgress, options = {}) {
        const { restoredOnly = false, shouldStop = () => false } = options;
        let retryKeys = null;
        if (Object.hasOwn(options, "retryKeys")) {
            if (!Array.isArray(options.retryKeys) || !Array.from(options.retryKeys).every(
                key => typeof key === "string" && /^[A-Z0-9]{8}$/.test(key))) {
                return Promise.reject(new Error("失败附件的标识无效，请查看归档明细。"));
            }
            retryKeys = new Set(options.retryKeys);
        }
        const result = { archived: 0, alreadyArchived: 0, shared: 0, skipped: 0, archivedBytes: 0, bytes: 0, observedFreeBytes: 0,
            fastVerified: 0, fullVerified: 0, failedFiles: 0, errors: [], resolvedKeys: [] };
        if (retryKeys?.size === 0) return Promise.resolve(result);
        const progress = this._progress(onProgress, result);
        progress?.emit("queued");
        return this._one(async () => {
            if (shouldStop()) return {...result, cancelled:true};
            this.passChanges = new Set();
            try { return await this._archiveCollection(collection, result, progress, restoredOnly, shouldStop, retryKeys); }
            finally { this.passChanges = null; }
        });
    }

    async _archiveCollection(collection, result, progress, restoredOnly, shouldStop, retryKeys) {
        if (!collection || collection.libraryID !== this.Z.Libraries.userLibraryID || collection.deleted) {
            throw new Error("请选择个人文献库中的普通分类。");
        }
        if (!await this._base()) throw new Error("请先设置 Zotero 的链接附件基目录。");
        progress?.emit("scan");
        let inventory = await this._inventory(collection);
        const candidates = [];
        const recordFailure = (targets, error) => {
            result.failedFiles++;
            for (const item of targets) result.errors.push({key:item.key, message:String(error.message || error)});
        };
        for (const group of inventory.groups.values()) {
            if (shouldStop()) return {...result, cancelled:true};
            if (!group.target) continue;
            const targets = group.items.filter((item, i) => group.refs[i].target && (!retryKeys || retryKeys.has(item.key)));
            if (!targets.length) continue;
            // A retry authorizes only these attachments. Account for every physical alias, including
            // unselected aliases in the same collection, without backing them up or granting permissions.
            const unselectedAlias = Boolean(retryKeys && targets.length !== group.items.length);
            if (restoredOnly && !unselectedAlias) {
                if (!group.items.some((item, i) => group.refs[i].target && this.state.entries[this._ref(item)]?.slot)) continue;
                const path = await this._safePath(group.path);
                if (!path || !(await this.io.exists(path))) {
                    if (path && retryKeys && this._isMappedCloudGroup(group, path)) {
                        result.alreadyArchived++;
                        result.resolvedKeys.push(...targets.map(item => item.key));
                    }
                    continue;
                }
                // An explicit re-archive can arrive before the queued item-modify
                // backup. Reconcile candidate moves without backing up new files.
                const moved = group.items.filter(item => {
                    const entry = this.state.entries[this._ref(item)];
                    return !this._record(item) && (entry?.archived || this._hasRestoreHistory(entry));
                });
                if (moved.length) {
                    try { await this._backup(moved, path, false, null, { relinkOnly: true }); }
                    catch (error) {
                        recordFailure(targets, error);
                        continue;
                    }
                }
                if (!group.items.some((item, i) => group.refs[i].target && this._wasArchived(this._record(item), path))) continue;
            }
            candidates.push({group, targets, unselectedAlias});
        }
        if (progress) {
            progress.index = result.alreadyArchived + result.failedFiles;
            progress.total = candidates.length + progress.index;
        }
        const archivedDigests = new Set();
        for (const {group, targets, unselectedAlias} of candidates) {
            if (shouldStop()) { result.cancelled = true; break; }
            if (progress) {
                progress.index++;
                progress.fileName = this.paths.filename(group.path);
                progress.emit("check");
            }
            const intent = this._intent(group);
            const currentGroup = async finalCheck => {
                const changes = finalCheck ? await this.Z.DB.valueQueryAsync("SELECT total_changes()") : inventory.changes;
                if (inventory.revision !== this.revision || changes !== inventory.changes) {
                    inventory = await this._inventory(collection);
                }
                return inventory.revision === this.revision ? inventory.groups.get(group.key) : null;
            };
            try {
                const path = await this._safePath(group.path);
                if (!path) { result.skipped++; continue; }
                if (!(await this.io.exists(path))) {
                    if (this._isMappedCloudGroup(group, path)) {
                        result.alreadyArchived++;
                        result.resolvedKeys.push(...targets.map(item => item.key));
                    } else result.skipped++;
                    continue;
                }
                // A freshly added attachment can share the same physical path as
                // a restored attachment. Selective eviction never authorizes it.
                if (group.blocked || unselectedAlias || (restoredOnly && !group.items.every(item => this._wasArchived(this._record(item), path)))) {
                    result.shared++;
                    continue;
                }
                const hash = group.outside ? await this.backend.sha256(path) : null;
                const isEligible = async (finalCheck, digest) => {
                    const current = await currentGroup(finalCheck);
                    if (!this._eligible(current, intent, path, digest)) return false;
                    if (retryKeys && !current.items.every((item, i) => current.refs[i].target && retryKeys.has(item.key))) return false;
                    if (restoredOnly && !current.items.every(item => this._wasArchived(this._record(item), path))) return false;
                    const oldIDs = new Set(group.items.map(it => it.id));
                    return oldIDs.size === current.items.length && current.items.every(it => oldIDs.has(it.id));
                };
                let release = { status: "shared" };
                if (await isEligible(false, hash)) release = await this._release(group, isEligible, progress, shouldStop, !!retryKeys);
                if (release.status === "stopped" || (shouldStop() && release.status !== "archived")) {
                    result.cancelled = true;
                    break;
                }
                if (release.status === "shared" && !retryKeys) {
                    // Record the selection only for existing attachment memberships
                    // and these exact bytes. A new paper in this collection receives
                    // no blanket permission, and every new outside edge still counts.
                    const current = await currentGroup(true);
                    if (current?.target && !current.blocked && await this.io.exists(path)) {
                        await this._remember(current, intent, path, hash || await this.backend.sha256(path));
                    }
                }
                result[release.status]++;
                if (release.status === "archived") {
                    result.resolvedKeys.push(...targets.map(item => item.key));
                    if (!archivedDigests.has(release.sha256)) {
                        archivedDigests.add(release.sha256);
                        result.archivedBytes += release.size;
                    }
                    result.bytes += release.bytes;
                    result.observedFreeBytes += release.observedFreeBytes;
                    if (release.verification === "version") result.fastVerified++;
                    else result.fullVerified++;
                }
            } catch (error) {
                recordFailure(targets, error);
                if (error.code === "BAIDU_AUTH_REQUIRED") result.needsAuthorization = true;
                if (error.code === "BAIDU_CLI_REQUIRED") {
                    result.requiredCLI = {state:"cliRequired", reason:error.reason, message:error.message};
                }
                if (this.state.pending || result.needsAuthorization || result.requiredCLI) break;
            }
        }
        if (retryKeys && !result.cancelled && !result.requiredCLI && !result.needsAuthorization) {
            // Distinguish an attachment that left the collection from a still-selected item with
            // an unavailable local path. Recheck membership after asynchronous transfer work.
            if (inventory.revision !== this.revision || inventory.changes !== await this.Z.DB.valueQueryAsync("SELECT total_changes()")) {
                inventory = await this._inventory(collection);
            }
            const changes = await this.Z.DB.valueQueryAsync("SELECT total_changes()");
            if (inventory.collectionLive && inventory.changes === changes && inventory.revision === this.revision) {
                const resolved = new Set(result.resolvedKeys);
                for (const key of retryKeys) if (!inventory.targetKeys.has(key)) resolved.add(key);
                result.resolvedKeys = [...resolved];
            }
        }
        progress?.emit("done");
        return result;
    }
};
