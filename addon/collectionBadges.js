/* Collection decorations for Zotero 10's recycled collection-tree rows. */
globalThis.BaiduArchiveCollectionBadges = class BaiduArchiveCollectionBadges {
    constructor({ Zotero, IOUtils, PathUtils, core, formatSize }) {
        this.Z = Zotero;
        this.io = IOUtils;
        this.core = core;
        this.formatSize = formatSize;
        this.path = PathUtils.join(core.folder, "collection-status.json");
        this.completed = {};
        this.running = new Set();
        this.waiting = new Set();
        this.groups = new Map();
        this.windows = new Map();
        this.queue = Promise.resolve();
    }

    async init() {
        if (await this.io.exists(this.path)) {
            const saved = await this.io.readJSON(this.path);
            if (saved.version !== 1 || !saved.collections || typeof saved.collections !== "object" || Array.isArray(saved.collections)) {
                throw new Error("分类状态记录格式不受支持。");
            }
            this.completed = saved.collections;
        }
        await this._scan();
        this.observer = this.Z.Notifier.registerObserver({ notify: () => this._schedule() },
            ["item", "collection", "collection-item"], "baidu-archive-collection-badges");
    }

    _schedule() {
        if (this.closed) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.refresh().catch(e => this.Z.logError(e)), 350);
    }

    _key(collection) {
        return collection.libraryID + "/" + collection.key;
    }

    _serial(task) {
        const next = this.queue.then(task);
        this.queue = next.catch(() => {});
        return next;
    }

    _save() {
        return this.io.writeJSON(this.path, {version: 1, collections: this.completed},
            {tmpPath: this.path + ".tmp", flush: true});
    }

    async _scan() {
        const ledger = this.core.state.entries;
        const groups = new Map();
        // With no archives and no previous operations, every row has its ordinary label.
        if (!this.running.size && !Object.keys(this.completed).length
                && !Object.values(ledger).some(entry => entry.archived || entry.wasArchived || entry.slot)) {
            this.groups = groups;
            return;
        }
        const lib = this.Z.Libraries.userLibraryID;
        // Aggregate direct memberships and all their live ancestors. An attachment
        // can also have its own direct collection memberships independently of its parent.
        const rows = await this.Z.DB.queryAsync(`SELECT * FROM (
            WITH RECURSIVE live(id, ckey, parent) AS (
                SELECT collectionID, key, parentCollectionID FROM collections
                WHERE libraryID=? AND parentCollectionID IS NULL
                  AND collectionID NOT IN (SELECT collectionID FROM deletedCollections)
                UNION ALL
                SELECT c.collectionID, c.key, c.parentCollectionID FROM collections c JOIN live p
                  ON c.parentCollectionID=p.id WHERE c.collectionID NOT IN (SELECT collectionID FROM deletedCollections)
            ), ancestors(leaf, id) AS (
                SELECT id, id FROM live
                UNION ALL SELECT a.leaf, l.parent FROM ancestors a JOIN live l ON l.id=a.id WHERE l.parent IS NOT NULL
            )
            SELECT DISTINCT c.ckey, i.key AS akey, a.path AS source
            FROM itemAttachments a JOIN items i USING(itemID)
              JOIN collectionItems ci ON ci.itemID IN (a.itemID, a.parentItemID)
              JOIN ancestors t ON t.leaf=ci.collectionID JOIN live c ON c.id=t.id
            WHERE i.libraryID=? AND a.linkMode=? AND substr(lower(a.path), -4) = '.pdf'
              AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID IN (a.itemID, a.parentItemID)))`,
            [lib, lib, this.Z.Attachments.LINK_MODE_LINKED_FILE]);
        // Only check physical files in collections for which a badge is possible.
        // Repeated parent/child memberships and physical aliases share one stat call.
        const relevant = new Set([...Object.keys(this.completed), ...this.running]);
        for (const row of rows) {
            const entry = ledger[lib + "/" + row.akey];
            if (entry?.source === row.source && (entry.archived || entry.wasArchived || entry.slot)) {
                relevant.add(lib + "/" + row.ckey);
            }
        }
        const disks = new Map();
        for (const row of rows) {
            const id = lib + "/" + row.ckey;
            if (!relevant.has(id)) continue;
            if (!groups.has(id)) groups.set(id, {cloud: new Set(), cloudDigests: new Set(), cloudBytes: 0, other: new Set(), local: new Set(),
                unknown: new Set(), restored: new Set(), history: false});
            const group = groups.get(id);
            const record = ledger[lib + "/" + row.akey];
            const token = row.akey + "|" + row.source;
            if (!disks.has(row.source)) {
                let path, present = null;
                try {
                    path = await this.core.displayPath(row.source,record?.slot);
                    if (path) present = await this.io.exists(path);
                } catch (_) {}
                disks.set(row.source, {path, present});
            }
            const {path, present} = disks.get(row.source);
            const mapped = path && record?.source === row.source && this.core._hasMapping(record)
                && (!record.slot || record.slot === path);
            const cloud = mapped && record.archived === true && present === false && this.core.state.pending?.path !== path;
            // In 0.1.0 a failed removal could leave archived=true on a local file.
            // A completed restore explicitly reset it to false and retained the slot.
            const restored = mapped && record.slot === path && present === true && (record.wasArchived
                || (record.wasArchived !== false && record.archived === false));
            if (cloud) {
                group.cloud.add(token);
                if (!group.cloudDigests.has(record.sha256)) {
                    group.cloudDigests.add(record.sha256);
                    group.cloudBytes += record.size;
                }
            }
            else {
                group.other.add(token);
                if (present === true) group.local.add(token);
                else group.unknown.add(token);
            }
            if (restored) group.restored.add(token);
            group.history ||= Boolean(cloud || restored || (mapped && record.wasArchived));
        }
        this.groups = groups;
    }

    refresh() {
        return this._serial(async () => { await this._scan(); this._paintAll(); });
    }

    restore() { return this.refresh(); }

    setWaiting(collections, needsLogin = false) {
        this.waitingForLogin = needsLogin;
        this.waiting = new Set(collections.map(collection => this._key(collection)));
        this._paintAll();
    }

    start(collection) {
        const key = this._key(collection);
        this.running.add(key);
        this._paintAll();
        return this._serial(async () => {
            this.completed[key] = {...this.completed[key], interrupted: true};
            await this._save();
        });
    }

    hasArchive(collection) {
        const key = this._key(collection);
        return Boolean(this.completed[key] || this.groups.get(key)?.history);
    }

    latestResult(collection) {
        const prior = this.completed[this._key(collection)];
        if (!prior) return null;
        const result = prior.lastResult;
        if (result && typeof result === "object" && !Array.isArray(result)) {
            const errors = Array.isArray(result.errors) ? result.errors.filter(row => row && typeof row === "object") : [];
            const snapshot = {...result, errors: errors.map(row => ({...row}))};
            delete snapshot.remainingFailures;
            const shown = new Set(snapshot.errors.map(row => row.key));
            const remaining = new Map();
            for (const row of this._pendingFailures(prior).values()) {
                if (!shown.has(row.key)) remaining.set(row.key, row);
            }
            if (remaining.size) snapshot.remainingFailures = [...remaining.values()];
            return snapshot;
        }
        // Earlier releases saved aggregate counts only. A newly started collection
        // can also have an interrupted marker before its first result exists.
        if (prior.failed === undefined && (!prior.interrupted || this.running.has(this._key(collection)))) return null;
        return {
            legacy: true, finishedAt: null, restoredOnly: null, interrupted: Boolean(prior.interrupted),
            archived: null, archivedBytes: null, alreadyArchived: null, bytes: null,
            failed: prior.failed || 0, shared: prior.shared || 0, skipped: prior.skipped || 0,
            errors: [], fatalMessage: ""
        };
    }

    _validAttachmentKey(key) {
        return typeof key === "string" && /^[A-Z0-9]{8}$/.test(key);
    }

    _pendingFailures(prior) {
        const result = prior?.lastResult;
        // 0.2.1 already saved exact errors, but no separate retry list. Once
        // a list exists, even an empty one is authoritative after a retry.
        let rows = prior?.pendingFailures;
        if (prior && !Object.hasOwn(prior, "pendingFailures") && Array.isArray(result?.errors)) {
            rows = result.errors.map(row => ({...row, restoredOnly:result.restoredOnly}));
        }
        const pending = new Map();
        for (const row of Array.isArray(rows) ? rows : []) {
            if (this._validAttachmentKey(row?.key) && typeof row.restoredOnly === "boolean") {
                pending.set(row.restoredOnly + "/" + row.key, {...row});
            }
        }
        return pending;
    }

    retryableFailures(collection, restoredOnly) {
        if (!collection || collection.deleted || collection.libraryID !== this.Z.Libraries?.userLibraryID) return null;
        const prior = this.completed[this._key(collection)];
        const pending = [...this._pendingFailures(prior).values()];
        if (!pending.length) return null;
        // Different historical selections can coexist. Retry one original
        // scope at a time, so a restored-only selection cannot become a full archive.
        const latestScope = prior.lastResult?.restoredOnly;
        const defaultScope = pending.some(row => row.restoredOnly === latestScope) ? latestScope : pending[0].restoredOnly;
        const scope = restoredOnly === undefined ? defaultScope : restoredOnly;
        const keys = pending.filter(row => row.restoredOnly === scope).map(row => row.key);
        return keys.length ? {keys, restoredOnly:scope} : null;
    }

    _mergeFailures(previous, result, report, retryKeys) {
        const pending = this._pendingFailures(previous);
        const requested = retryKeys === undefined ? null : new Set(Array.isArray(retryKeys) ? retryKeys : []);
        for (const failure of result.errors) {
            if (!this._validAttachmentKey(failure.key) || (requested && !requested.has(failure.key))) continue;
            pending.set(result.restoredOnly + "/" + failure.key, {...failure, restoredOnly:result.restoredOnly});
        }
        // A failure can be followed by confirmed removal from this collection
        // within the same pass. Keep its error report, settle its retry keys.
        for (const key of Array.isArray(report?.resolvedKeys) ? report.resolvedKeys : []) {
            if (requested && !requested.has(key)) continue;
            pending.delete("false/" + key);
            pending.delete("true/" + key);
        }
        return [...pending.values()];
    }

    // A private, explicitly identified historical result can supply keys that
    // the pre-0.2.1 collection record never stored. The original count and all
    // distinct keys must be accounted for before any change to the record.
    recoverLegacyFailures(collection, receipt) {
        return this._serial(async () => {
            const key = this._key(collection), previous = this.completed[key];
            const validCount = value => Number.isSafeInteger(value) && value >= 0;
            if (collection.libraryID !== this.Z.Libraries?.userLibraryID || collection.deleted
                || receipt?.libraryID !== collection.libraryID || receipt.collectionKey !== collection.key
                || !previous || previous.lastResult || Object.hasOwn(previous, "pendingFailures") || previous.interrupted
                || !validCount(receipt.failed) || !receipt.failed || receipt.failed !== previous.failed
                || !validCount(receipt.shared) || receipt.shared !== previous.shared
                || !validCount(receipt.skipped) || receipt.skipped !== previous.skipped
                || typeof receipt.restoredOnly !== "boolean" || !Number.isSafeInteger(receipt.finishedAt) || receipt.finishedAt <= 0 || receipt.finishedAt > Date.now()
                || !Array.isArray(receipt.errors) || receipt.errors.length !== receipt.failed
                || new Set(receipt.errors.map(row=>row?.key)).size !== receipt.failed
                || receipt.errors.some(row=>!this._validAttachmentKey(row?.key) || typeof row.message !== "string" || !row.message.trim())) {
                throw new Error("历史失败明细与本分类的旧归档记录不符。");
            }
            if (this.running.has(key) || this.waiting.has(key)) throw new Error("请等待本分类的归档任务结束。");
            const errors = receipt.errors.map(({key, fileName, message})=>({key,
                fileName:typeof fileName === "string" ? fileName : "", message}));
            await this._scan();
            const group = this.groups.get(key);
            const members = new Set([...(group?.cloud || []), ...(group?.other || [])].map(token=>token.split("|",1)[0]));
            if (this.running.has(key) || this.waiting.has(key) || this.completed[key] !== previous) {
                throw new Error("分类归档记录已改变。");
            }
            const prior = this.latestResult(collection);
            const next = {...previous, lastResult:{...prior, finishedAt:receipt.finishedAt, restoredOnly:receipt.restoredOnly, errors},
                pendingFailures:errors.filter(row=>members.has(row.key)).map(row=>({...row, restoredOnly:receipt.restoredOnly}))};
            this.completed[key] = next;
            try { await this._save(); }
            catch (error) { this.completed[key] = previous; throw error; }
            this._paintAll();
            return this.retryableFailures(collection);
        });
    }

    async _result(collection, report, restoredOnly, error) {
        const errors = [];
        for (const failure of report?.errors || []) {
            const key = failure.key || "";
            let fileName = failure.fileName || "";
            if (key && !fileName && this.Z.Items) {
                try {
                    const item = await this.Z.Items.getByLibraryAndKeyAsync(collection.libraryID, key);
                    fileName = item?.attachmentFilename || "";
                } catch (_) {
                    // A removed or unreadable item still has a useful key and error message.
                }
            }
            errors.push({key, fileName, message: failure.message});
        }
        return {
            finishedAt: Date.now(), restoredOnly, interrupted: !report || Boolean(report.cancelled),
            archived: report?.archived || 0, archivedBytes: report?.archivedBytes || 0,
            alreadyArchived: report?.alreadyArchived || 0, bytes: report?.bytes || 0,
            shared: report?.shared || 0, skipped: report?.skipped || 0,
            failed: errors.length, errors, fatalMessage: error ? String(error.message || error) : ""
        };
    }

    finish(collection, report, {restoredOnly = false, retryKeys, error} = {}) {
        const key = this._key(collection);
        return this._serial(async () => {
            try {
                const previous = this.completed[key] || {};
                const result = await this._result(collection, report, restoredOnly, error);
                if (retryKeys !== undefined) result.retryOnly = true;
                const pendingFailures = this._mergeFailures(previous, result, report, retryKeys);
                let knownLocal = previous.knownLocal || [];
                try {
                    // Keep the running flag during the scan so it includes all-shared collections.
                    await this._scan();
                    if (retryKeys === undefined && !restoredOnly && !result.interrupted && !result.failed && !result.skipped) {
                        knownLocal = Array.from(this.groups.get(key)?.other || []);
                    }
                } finally {
                    // A badge refresh can fail independently of the archive. Retain the result either way.
                    this.completed[key] = {
                        interrupted: result.interrupted, failed: result.failed, skipped: result.skipped,
                        shared: restoredOnly || retryKeys !== undefined ? previous.shared || result.shared : result.shared,
                        knownLocal, lastResult: result, pendingFailures
                    };
                    await this._save();
                }
            } finally {
                this.running.delete(key);
                this._paintAll();
            }
        });
    }

    _status(key) {
        if (this.running.has(key)) return {state: "running", text: "归档中", tip: "正在校验并归档该分类及子分类的外链 PDF。"};
        if (this.waiting.has(key)) return {state: "waiting", text: this.waitingForLogin ? "等待登录" : "等待归档",
            tip: this.waitingForLogin ? "重新连接百度网盘后，队列将按顺序继续归档。" : "轮到该分类后将自动开始归档。"};
        const prior = this.completed[key], group = this.groups.get(key);
        if (!prior && !group) return null;
        const cloud = group?.cloud.size || 0;
        const size = this.formatSize(group?.cloudBytes ?? 0);
        const local = group?.local.size || 0;
        const unknown = group?.unknown.size || 0;
        const counts = "该分类及其子分类的外链 PDF 附件记录：仅云端 " + cloud + " 条，本机 " +
            local + " 条，状态待确认 " + unknown + " 条。仅云端的 PDF 共 " + size + "，相同内容只计一次。"
            + (prior?.shared ? "上次归档保留 " + prior.shared + " 份共用 PDF。" : "");
        if (!prior) {
            if (cloud) return {state: "cloud", text: "含云端附件 " + size, tip: counts};
            if (group?.restored.size) return {state: "restored", text: "含已取回附件", tip: counts};
            return null;
        }
        const expected = new Set(prior.knownLocal || []);
        const fresh = [...(group?.other || [])].some(token => !expected.has(token));
        const pendingCount = Array.isArray(prior.pendingFailures)
            ? new Set(prior.pendingFailures.filter(row=>this._validAttachmentKey(row?.key)).map(row=>row.key)).size : 0;
        if (prior.interrupted || prior.failed || pendingCount || fresh || unknown || (prior.skipped && group?.other.size)) {
            const why = prior.interrupted ? "上次归档中断。" : prior.failed ? "上次归档有 " + prior.failed + " 个文件失败。" :
                pendingCount ? "仍有 " + pendingCount + " 个归档失败附件待处理。" :
                unknown ? "存在本地缺失或无法确认的附件。" : fresh ? "有新加入或已恢复的本地附件。" : "上次归档有跳过的文件。";
            return {state: "partial", text: "部分归档 " + size, tip: why + counts};
        }
        if (!group) return null;
        return {state: "archived", text: "已归档 " + size, tip: counts};
    }

    attach(win) {
        if (this.windows.has(win)) return;
        const doc = win.document;
        const root = doc.getElementById("zotero-collections-tree");
        if (!root) return;
        const style = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
        style.textContent = ".baidu-archive-badge { margin-inline-start: .5em; font-size: .82em; opacity: .85; flex: none; white-space: nowrap; pointer-events: auto; }";
        doc.documentElement.append(style);
        const observer = new win.MutationObserver(() => this._paint(win));
        this.windows.set(win, {root, observer, style});
        observer.observe(root, {childList: true, subtree: true});
        this._paint(win);
    }

    _paintAll() {
        for (const win of this.windows.keys()) this._paint(win);
    }

    _paint(win) {
        const entry = this.windows.get(win);
        const view = win.ZoteroPane?.collectionsView;
        if (!entry || !view) return;
        const prefix = view.id + "-row-";
        for (const row of entry.root.querySelectorAll('.row[role="treeitem"]')) {
            if (!row.id.startsWith(prefix)) continue;
            const index = Number(row.id.slice(prefix.length));
            if (!Number.isInteger(index)) continue;
            const model = view.getRow(index);
            const display = !row.classList.contains("editing") && model?.isCollection() && this._status(this._key(model.ref));
            let node = row.querySelector(".baidu-archive-badge");
            if (!display) { node?.remove(); continue; }
            if (!node) {
                const label = row.querySelector(".cell-text");
                if (!label) continue;
                node = win.document.createElementNS("http://www.w3.org/1999/xhtml", "span");
                node.className = "baidu-archive-badge";
                label.after(node);
            }
            if (node.textContent !== display.text) node.textContent = display.text;
            node.dataset.state = display.state;
            node.title = display.tip;
        }
    }

    detach(win) {
        const entry = this.windows.get(win);
        if (!entry) return;
        entry.observer.disconnect();
        entry.root.querySelectorAll(".baidu-archive-badge").forEach(node => node.remove());
        entry.style.remove();
        this.windows.delete(win);
    }

    async close() {
        this.closed = true;
        clearTimeout(this.timer);
        if (this.observer) this.Z.Notifier.unregisterObserver(this.observer);
        for (const win of this.windows.keys()) this.detach(win);
        await this.queue;
    }
};
