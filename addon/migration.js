/* Portable attachment metadata lives beside the linked PDFs copied to a new computer.
 * Each installation owns one file. No local eviction permissions are transferred. */
globalThis.BaiduArchiveMigration = class BaiduArchiveMigration {
    constructor(core) {
        this.core = core;
        this.Z = core.Z;
        this.io = core.io;
        this.paths = core.paths;
        this.filename = /^ZoteroArchive-Migration-([0-9a-f-]{36})\.json$/i;
    }

    device() {
        const pref = "extensions.baidu-archive.migrationDevice";
        let id = Services.prefs.getStringPref(pref, "");
        if (!/^[0-9a-f-]{36}$/i.test(id)) {
            id = Services.uuid.generateUUID().toString().slice(1, -1);
            Services.prefs.setStringPref(pref, id);
        }
        return id;
    }

    owner() {
        return {user: String(this.Z.Users.getCurrentUserID() || ""), local: String(this.Z.Users.getLocalUserKey() || "")};
    }

    sameOwner(owner) {
        const current = this.owner();
        if (current.user && owner?.user) return current.user === owner.user;
        return Boolean(current.local && current.local === owner?.local);
    }

    async textDigest(value) {
        const crypto = Services.appShell.hiddenDOMWindow.crypto;
        const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
        return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2,"0")).join("");
    }

    async base() {
        const base = await this.core._base();
        if (!base || !(await this.io.exists(base))) throw new Error("请先在 Zotero 设置里选择已复制的链接附件基目录。");
        return base;
    }

    async checkIndexPath(base, file) {
        if (this.paths.parent(file) !== base) throw new Error("迁移清单不在附件基目录。");
        if (this.Z.isWin) {
            if (!await this.core.backend.safeWindowsPath(base, file)) throw new Error("无法确认迁移清单的磁盘位置。");
        } else {
            const node = this.Z.File.pathToFile(file);
            if (await this.io.exists(file) && node.isSymlink()) throw new Error("迁移清单指向了其他位置。");
            try { if (node.isSymlink()) throw new Error("迁移清单指向了其他位置。"); }
            catch (err) { if (err.message === "迁移清单指向了其他位置。") throw err; }
        }
    }

    schedule() {
        if (this.closed || !Object.keys(this.core.state.entries).length) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            if (this.scheduled) return;
            this.scheduled = this.prepare(undefined, false).catch(error => this.Z.logError(error))
                .finally(() => { this.scheduled = null; });
        }, 3500);
    }

    close() {
        this.closed = true;
        clearTimeout(this.timer);
    }

    prepare(progress, full = true) {
        return this.core._one(async () => {
            if (this.closed) return;
            const base = await this.base();
            const owner = this.owner();
            if (!owner.user && !owner.local) throw new Error("无法确认当前 Zotero 文献库。");
            const lib = this.Z.Libraries.userLibraryID;
            const rows = await this.Z.DB.queryAsync(
                "SELECT a.itemID AS id FROM itemAttachments a JOIN items i USING(itemID) WHERE i.libraryID=? AND a.linkMode=? " +
                "AND lower(substr(a.path,-4))='.pdf' AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID IN (a.itemID,a.parentItemID)) ORDER BY a.itemID",
                [lib, this.Z.Attachments.LINK_MODE_LINKED_FILE]);
            const entries = [];
            let ignored = 0;
            for (const {id} of rows) {
                const item = await this.Z.Items.getAsync(id);
                if (!this.core._pdf(item)) continue;
                const source = item.attachmentPath;
                const path = await this.core._safePath(this.core._source(item));
                const relative = path && this.core.relativePDFPath(base, path);
                if (!relative) { ignored++; continue; }
                const record = this.core._record(item);
                const mapped = this.core._hasMapping(record);
                const local = await this.io.exists(path);
                const row = {key:item.key, parent:item.parentKey || "", relative, local};
                if (!source.startsWith("attachments:")) row.sourceHash = await this.textDigest(source);
                if (mapped) {
                    row.cloud = {sha256:record.sha256, size:record.size, archived:!!record.archived,
                        wasArchived:!!record.wasArchived || this.core._wasArchived(record,path)};
                }
                if (full && local) row.localHash = await this.core.backend.sha256(path);
                if (source !== item.attachmentPath || !!local !== await this.io.exists(path)) {
                    throw new Error("准备换机期间附件发生变化，请重试。");
                }
                entries.push(row);
                progress?.({stage:"scan",fileName:relative,index:entries.length,total:rows.length,completed:entries.length});
            }
            if (await this.base() !== base) throw new Error("准备换机期间基目录发生变化。");
            const id = this.device();
            const contents = {format:"zotero-baidu-archive-migration",version:1,device:id,owner,
                created:new Date().toISOString(),entries};
            const file = this.paths.join(base, "ZoteroArchive-Migration-" + id + ".json");
            const scratch = this.paths.join(base, ".zotero-baidu-index-" + Services.uuid.generateUUID().toString() + ".tmp");
            await this.checkIndexPath(base,file);
            if (await this.io.exists(file)) {
                const previous = await this.io.readJSON(file);
                if (previous?.format !== contents.format || previous.version !== 1 || !this.sameOwner(previous.owner)
                    || previous.device !== id || !Array.isArray(previous.entries)) {
                    throw new Error("已有清单属于不同的文献库或格式，已保留原件。");
                }
                // An incomplete library sync or temporarily inaccessible folder
                // must not discard mappings already carried by this device.
                const presentKeys = new Set(entries.map(entry => entry.key));
                for (const entry of previous.entries) {
                    if (!presentKeys.has(entry.key)) entries.push(entry);
                }
            }
            // Atomic replacement prevents a copy in progress from exposing partial JSON.
            try {
                await this.io.writeJSON(scratch,contents,{noOverwrite:true,flush:true});
                await this.checkIndexPath(base,file);
                await this.io.move(scratch,file);
            } finally { await this.io.remove(scratch,{ignoreAbsent:true}); }
            return {file, total:entries.length, ignored};
        });
    }

    async candidates() {
        const base = await this.base();
        const names = await this.io.getChildren(base);
        const candidates = [];
        for (const file of names) {
            if (!this.filename.test(this.paths.filename(file))) continue;
            await this.checkIndexPath(base,file);
            const stat = await this.io.stat(file);
            if (stat.type !== "regular" || stat.size > 128*1024*1024) continue;
            const data = await this.io.readJSON(file);
            if (data?.format !== "zotero-baidu-archive-migration" || data.version !== 1 || !this.sameOwner(data.owner)) continue;
            if (this.paths.filename(file).toLowerCase() !== ("ZoteroArchive-Migration-"+data.device+".json").toLowerCase()
                || !Number.isFinite(Date.parse(data.created)) || !Array.isArray(data.entries)) continue;
            candidates.push({file,data});
        }
        return candidates.sort((a,b) => Date.parse(b.data.created)-Date.parse(a.data.created));
    }

    validate(row, seen) {
        const hex = s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
        if (!row || !/^[A-Z0-9]{8}$/.test(row.key) || seen.has(row.key)
            || !(row.parent === "" || /^[A-Z0-9]{8}$/.test(row.parent)) || !this.core.validRelativePDF(row.relative)
            || typeof row.local !== "boolean" || (row.localHash !== undefined && !hex(row.localHash))
            || (row.sourceHash !== undefined && !hex(row.sourceHash))) throw new Error("换机清单含有无法验证的附件记录。");
        if (row.cloud && (!hex(row.cloud.sha256) || !Number.isSafeInteger(row.cloud.size) || row.cloud.size < 0
            || typeof row.cloud.archived !== "boolean" || typeof row.cloud.wasArchived !== "boolean")) {
            throw new Error("换机清单含有无法验证的云端记录。");
        }
        seen.add(row.key);
    }

    async restore(progress, selectedFile) {
        return this.core._one(async () => {
            const base = await this.base();
            const options = await this.candidates();
            let source;
            if (selectedFile) source = options.find(i=>i.file === selectedFile);
            else {
                const foreign = options.filter(i=>i.data.device !== this.device());
                if (foreign.length > 1) throw new Error("目录中有多台旧电脑的清单，请通过工具菜单选择迁移来源。");
                source = foreign[0] || options[0];
            }
            if (!source) throw new Error("未找到当前 Zotero 文献库的迁移清单。请先恢复原文献库并复制整个附件目录。");
            const rows = source.data.entries, seen = new Set();
            for (const row of rows) this.validate(row,seen);
            const counts = {total:rows.length,local:0,cloud:0,missing:0,conflicts:0,unmatched:0};
            const lib = this.Z.Libraries.userLibraryID;
            for (const [index,row] of rows.entries()) {
                const item = await this.Z.Items.getByLibraryAndKeyAsync(lib,row.key);
                const dest = await this.core.safeDestination(row.relative);
                let outcome = "unmatched";
                if (this.core._pdf(item) && (item.parentKey || "") === row.parent && dest) {
                    if (await this.base() !== base) throw new Error("接续期间附件基目录发生变化，请重试。");
                    outcome = await this.apply(item,row,base,dest);
                }
                counts[outcome]++;
                progress?.({stage:"check",fileName:row.relative,index:index+1,total:rows.length,completed:index+1});
            }
            return counts;
        });
    }

    async saveMapping(item, row, base, dest, archived, history) {
        const core = this.core, ref = core._ref(item);
        const old = core.state.entries[ref], grant = core.state.permissions[ref];
        const entry = {source:item.attachmentPath,relativePath:row.relative,basePath:base,
            size:row.cloud.size,sha256:row.cloud.sha256,remotePath:core.backend.pathForDigest(row.cloud.sha256),
            archived,wasArchived:history,slot:history || archived ? dest : undefined,cloudObject:null};
        core.state.entries[ref] = entry;
        delete core.state.permissions[ref];
        try { await core._save(); }
        catch (error) {
            if (old) core.state.entries[ref] = old; else delete core.state.entries[ref];
            if (grant) core.state.permissions[ref] = grant;
            throw error;
        }
    }

    async apply(item,row,base,dest) {
        const core = this.core, ref = core._ref(item), source = item.attachmentPath;
        const raw = core._source(item);
        const current = await core._safePath(raw);
        const oldAbsolute = row.sourceHash && !source.startsWith("attachments:") && await this.textDigest(source) === row.sourceHash;
        if (current !== dest && !oldAbsolute) return "unmatched";
        const old = core.state.entries[ref];
        if (old && (!core._hasMapping(old) || !row.cloud || old.sha256 !== row.cloud.sha256)) return "conflicts";
        const present = await this.io.exists(dest);
        const hash = present && (row.cloud || row.localHash) ? await core.backend.sha256(dest) : null;
        const matchesCloud = present && row.cloud && hash === row.cloud.sha256
            && (await core.backend.stat(dest))?.size === row.cloud.size;
        const conflict = present && ((row.localHash && hash !== row.localHash) || (row.cloud?.archived && !matchesCloud));
        if (conflict) {
            // Reserve an archived attachment's original content so a later open
            // or background backup cannot silently adopt the occupying PDF.
            if (!old && row.cloud?.archived && current === dest && source === item.attachmentPath) {
                await this.saveMapping(item,row,base,dest,true,true);
            }
            return "conflicts";
        }
        if (!present && (!row.cloud || (row.local && row.localHash !== row.cloud.sha256)
            || (!row.local && !row.cloud.archived))) return "missing";
        if (await this.base() !== base || await core.safeDestination(row.relative) !== dest
            || source !== item.attachmentPath || item.deleted || present !== await this.io.exists(dest)) return "conflicts";
        if (current !== dest) {
            // Preserve the attachment key and all note and annotation relationships.
            if (raw && core.nativeAbsolute(raw)) {
                const oldLocation = this.Z.isWin ? await core.backend.safeWindowsPath(this.paths.parent(raw),raw) : raw;
                if (!oldLocation || await this.io.exists(oldLocation)) return "conflicts";
            }
            try {
                item.attachmentPath = dest;
                if (await core._safePath(core._source(item)) !== dest) throw new Error("无法关联原附件。");
                await item.saveTx({skipDateModifiedUpdate:true});
            } catch (error) { item.attachmentPath = source; throw error; }
        }
        if (row.cloud) {
            const history = !!(old?.wasArchived || row.cloud.wasArchived || row.cloud.archived);
            await this.saveMapping(item,row,base,dest,!present,history);
        }
        return present ? "local" : "cloud";
    }
};
