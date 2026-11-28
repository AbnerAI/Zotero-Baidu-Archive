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
            if (saved.version !== 1 || !saved.collections || typeof saved.collections !== "object") {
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
        if (prior.lastResult) {
            const result = prior.lastResult;
            return {...result, errors: result.errors.map(error => ({...error}))};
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

    finish(collection, report, {restoredOnly = false, error} = {}) {
        const key = this._key(collection);
        return this._serial(async () => {
            try {
                const previous = this.completed[key] || {};
                const result = await this._result(collection, report, restoredOnly, error);
                let knownLocal = previous.knownLocal || [];
                try {
                    // Keep the running flag during the scan so it includes all-shared collections.
                    await this._scan();
                    if (!restoredOnly && !result.interrupted && !result.failed && !result.skipped) {
                        knownLocal = Array.from(this.groups.get(key)?.other || []);
                    }
                } finally {
                    // A badge refresh can fail independently of the archive. Retain the result either way.
                    this.completed[key] = {
                        interrupted: result.interrupted, failed: result.failed, skipped: result.skipped,
                        shared: restoredOnly ? previous.shared || result.shared : result.shared,
                        knownLocal, lastResult: result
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
        if (prior.interrupted || prior.failed || fresh || unknown || (prior.skipped && group?.other.size)) {
            const why = prior.interrupted ? "上次归档中断。" : prior.failed ? "上次归档有 " + prior.failed + " 个文件失败。" :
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
