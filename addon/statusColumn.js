/* Native item-tree column. Sorting and painting only consult in-memory snapshots. */
globalThis.BaiduArchiveStatusColumn = class BaiduArchiveStatusColumn {
    constructor({Zotero, IOUtils, core}) {
        this.Z = Zotero;
        this.io = IOUtils;
        this.core = core;
        this.windows = new Map();
        this.disk = new Map();
        this.records = new Map();
        this.hashes = new Map();
        this.revisions = new Map();
        this.byID = new Map();
        this.ancestors = new Map();
        this.locationLegend = "☁️ 表示本插件已校验的百度网盘归档副本。💻 表示当前本机有文件。此列不显示百度网盘客户端的同步状态。";
        this.labels = {cloud: "仅云端", restored: "已取回", shared: "共用保留", backed: "本地有备份",
            local: "本地", changed: "本地已修改，云端为旧版", restoredChanged: "已取回，本地已修改", unchecked: "本机有文件，云端版本待核对", conflict: "当前链接指向的 PDF 与此附件原归档的内容不同，云端副本仍保留", missing: "本地缺失", unknown: "待确认"};
    }

    async init(pluginID) {
        this.key = this.Z.ItemTreeManager.registerColumn({
            pluginID, dataKey: "archiveStatus", label: "存放位置", enabledTreeIDs: ["main"],
            defaultIn: ["default"], width: "136", minWidth: 65, zoteroPersist: ["width"],
            dataProvider: item => this._text(item.id, this.Z.getMainWindow()),
            renderCell: (index, data, col, first, doc) => {
                const cell = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
                cell.className = "cell " + col.className;
                const win = doc.defaultView;
                const item = win.ZoteroPane.itemsView.getRow(index)?.ref;
                const status = item ? this._display(item.id, win) : {icons:"", detail:data || ""};
                cell.textContent = status.icons;
                if (status.detail) {
                    cell.title = status.detail + "\n" + this.locationLegend;
                    cell.setAttribute("aria-label", cell.title);
                }
                return cell;
            }
        });
        if (!this.key) throw new Error("注册 Zotero 归档状态列失败");
        this.observer = this.Z.Notifier.registerObserver({notify: (_event, type, ids) => {
            if (type === "item") {
                this.disk = new Map(this.disk);
                for (const id of ids) for (const ref of this.byID.get(Number(id)) || []) {
                    this.disk.delete(ref.path);
                    this._invalidateHash(ref.path);
                }
            }
            this._schedule();
        }}, ["item", "collection", "collection-item"], "baidu-archive-column");
        this.refresh().catch(error => this.Z.logError(error));
    }

    _schedule() {
        if (this.closed) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this._request().catch(error => this.Z.logError(error)), 350);
    }

    refresh(item) {
        // During a large archive the controller calls this on each actual release.
        // Invalidate the changed slots without re-statting the rest of the library.
        const records = new Map();
        const changed = new Set();
        for (const [id, entry] of Object.entries(this.core.state.entries)) {
            const marker = JSON.stringify([entry.archived, entry.wasArchived, entry.slot, entry.source, entry.sha256]);
            records.set(id,marker);
            if (entry.slot && marker !== this.records.get(id)) changed.add(entry.slot);
        }
        this.records = records;
        if (item?.getFilePath) {
            const path = item.getFilePath();
            if (path) {
                changed.add(path);
                this._invalidateHash(path);
            }
        }
        this.disk = changed.size ? new Map(this.disk) : new Map();
        for (const path of changed) this.disk.delete(path);
        return this._request();
    }

    _request() {
        if (this.closed) return Promise.resolve();
        this.dirty = true;
        if (!this.scanning) {
            this.scanning = (async () => {
                do {
                    this.dirty = false;
                    await this._scan();
                } while (this.dirty && !this.closed);
                if (!this.closed) this._redraw();
            })().finally(() => { this.scanning = null; });
        }
        return this.scanning;
    }

    _redraw() {
        for (const win of this.windows.keys()) {
            const view = win.ZoteroPane?.itemsView;
            view?.invalidateRowCache(true);
            view?.tree?.invalidate();
        }
    }

    _invalidateHash(path) {
        this.hashes.delete(path);
        this.revisions.set(path, (this.revisions.get(path) || 0) + 1);
    }

    async _proof(path, sizes) {
        // No network requests. Compare local bytes only to a recorded, fully
        // read-back cloud version, and refuse to cache a moving target.
        const revision = this.revisions.get(path);
        const stamp = s => [s.size, s.lastModified, s.creationTime].join("/");
        try {
            const before = await this.io.stat(path);
            if (before.type !== "regular") return null;
            if (this.revisions.get(path) !== revision) return null;
            if (sizes && !sizes.has(before.size)) return {size:before.size,digest:null};
            const version = stamp(before);
            const cached = this.hashes.get(path);
            if (Number.isFinite(before.lastModified) && cached?.stamp === version) return cached;
            const digest = await this.io.computeHexDigest(path,"sha256");
            const after = await this.io.stat(path);
            if (stamp(after) !== version || this.revisions.get(path) !== revision) return null;
            const proof = {stamp:version,digest,size:after.size};
            if (Number.isFinite(before.lastModified)) this.hashes.set(path, proof);
            return proof;
        } catch (_) { return null; }
    }

    async _scan() {
        const lib = this.Z.Libraries.userLibraryID;
        const disk = this.disk;
        const rows = await this.Z.DB.queryAsync(`SELECT a.itemID AS id, a.parentItemID AS parent, a.path AS source, i.key AS akey,
            EXISTS(SELECT 1 FROM deletedItems d WHERE d.itemID IN (a.itemID,a.parentItemID)) AS trash
            FROM itemAttachments a JOIN items i USING(itemID)
            WHERE i.libraryID=? AND a.linkMode=? AND substr(lower(a.path), -4)='.pdf'`, [lib,this.Z.Attachments.LINK_MODE_LINKED_FILE]);
        const collections = await this.Z.DB.queryAsync(`SELECT c.collectionID AS id, c.parentCollectionID AS parent
            FROM collections c WHERE c.libraryID=? AND c.collectionID NOT IN (SELECT collectionID FROM deletedCollections)`, [lib]);
        const edges = await this.Z.DB.queryAsync(`SELECT ci.itemID AS id, ci.collectionID AS col
            FROM collectionItems ci JOIN collections c USING(collectionID) WHERE c.libraryID=?`, [lib]);
        const parents = new Map(collections.map(row => [row.id, row.parent]));
        const ancestors = new Map();
        for (const {id} of collections) {
            const path = new Set();
            let next = id;
            while (next && parents.has(next) && !path.has(next)) { path.add(next); next = parents.get(next); }
            if (!next) ancestors.set(id, path);
        }
        const membership = new Map();
        for (const {id, col} of edges) {
            if (!ancestors.has(col)) continue;
            if (!membership.has(id)) membership.set(id, []);
            membership.get(id).push(col);
        }

        const refs = [], groups = new Map(), byID = new Map(), resolved = new Map();
        for (const row of rows) {
            let path;
            if (!resolved.has(row.source)) {
                try {
                    path = await this.core.displayPath(row.source,this.core.state.entries[lib + "/" + row.akey]?.slot);
                } catch (_) {}
                resolved.set(row.source,path);
            } else path = resolved.get(row.source);
            const groupKey = path || row.source;
            if (!groups.has(groupKey)) groups.set(groupKey, {collections:new Set(), unfiled:false});
            const group = groups.get(groupKey);
            const assigned = [...(membership.get(row.id) || []), ...(membership.get(row.parent) || [])];
            for (const col of assigned) group.collections.add(col);
            if (row.trash || !assigned.length) group.unfiled = true;
            if (row.trash) continue;
            const ref = {id:row.id, path, group, groupKey, row, state:"unknown"};
            refs.push(ref);
            byID.set(row.id,[ref]);
            if (row.parent) {
                if (!byID.has(row.parent)) byID.set(row.parent,[]);
                byID.get(row.parent).push(ref);
            }
        }

        // Bound native IO concurrency. Library startup stats every distinct linked
        // path once; ordinary Zotero events only re-stat their affected items.
        const paths = [...new Set(refs.map(ref => ref.path).filter(p => p && !disk.has(p)))];
        let cursor = 0;
        const statNext = async () => {
            while (cursor < paths.length && !this.closed) {
                const path = paths[cursor++];
                let present = null;
                try { present = await this.io.exists(path); } catch (_) {}
                disk.set(path,present);
            }
        };
        await Promise.all(Array.from({length:Math.min(paths.length, 12)}, statNext));
        const mappedLocal = new Map();
        for (const ref of refs) {
            const record = this.core.state.entries[lib + "/" + ref.row.akey];
            const present = disk.get(ref.path);
            const valid = record && (record.source === ref.row.source || (present === true && record.archived))
                && this.core._hasMapping(record);
            if (present === false) {
                ref.state = valid && record.archived && (!record.slot || record.slot === ref.path) ? "cloud" : "missing";
                ref.location = ref.state;
            } else if (present === true) {
                ref.location = "local";
                ref.state = valid ? "unchecked" : "local";
                if (valid) {
                    if (!mappedLocal.has(ref.path)) mappedLocal.set(ref.path, []);
                    mappedLocal.get(ref.path).push({ref,record,restored:this.core._wasArchived(record,ref.path)});
                }
            } else ref.location = "unknown";
        }
        this.byID = byID;
        this.ancestors = ancestors;
        if (!mappedLocal.size || this.closed) return;
        this._redraw();
        const files = Array.from(mappedLocal);
        let next = 0;
        const verify = async () => {
            while (next < files.length && !this.closed) {
                const [path,entries] = files[next++];
                const proof = await this._proof(path,new Set(entries.map(e => e.record.size)));
                for (const {ref,record,restored} of entries) {
                    if (!proof) continue;
                    const match = proof.size === record.size && proof.digest === record.sha256;
                    if (record.archived && !match) {
                        ref.location = ref.state = "conflict";
                        continue;
                    }
                    ref.location = match ? "both" : "local";
                    ref.state = match ? (restored ? "restored" : "backed") : (restored ? "restoredChanged" : "changed");
                }
            }
        };
        await Promise.all(Array.from({length:Math.min(3,files.length)},verify));
    }

    _text(id, win) { return this._display(id, win).detail; }

    _display(id, win) {
        const refs = this.byID.get(id);
        if (!refs) return {icons:"", detail:""};
        const selected = win?.ZoteroPane?.getSelectedCollection?.()?.id;
        const perFile = new Map();
        const rank = {conflict:6,both:5,local:4,cloud:3,missing:2,unknown:1};
        for (const ref of refs) {
            let label = ref.state;
            if (selected && (label === "local" || label === "backed")) {
                const assignments = [...ref.group.collections];
                if (assignments.some(c => this.ancestors.get(c)?.has(selected)) &&
                    (ref.group.unfiled || assignments.some(c => !this.ancestors.get(c)?.has(selected)))) label = "shared";
            }
            const existing = perFile.get(ref.groupKey);
            if (!existing || rank[ref.location] > rank[existing.location]
                || (ref.location === existing.location && label === "restored")) {
                perFile.set(ref.groupKey,{label, location:ref.location});
            }
        }
        const counts = new Map(), locations = new Map();
        for (const {label,location} of perFile.values()) {
            counts.set(label,(counts.get(label) || 0) + 1);
            locations.set(location,(locations.get(location) || 0) + 1);
        }
        const symbols = {cloud:"☁️", both:"💻☁️",local:"💻",conflict:"⚠️ 占用",missing:"⚠️",unknown:"待核对"};
        const icons = Object.entries(symbols).filter(([v])=>locations.has(v))
            .map(([v,icon])=>perFile.size === 1 ? icon : icon + " " + locations.get(v)).join(" · ");
        const detail = Object.entries(this.labels).filter(([key]) => counts.has(key))
            .map(([key,label]) => perFile.size === 1 ? label : label + " " + counts.get(key)).join(" · ");
        return {icons,detail};
    }

    attach(win) {
        if (this.windows.has(win)) return;
        const state = {timer:null, views:new WeakSet(), focus:() => {
            this.disk = new Map();
            this._schedule();
        }};
        this.windows.set(win,state);
        win.addEventListener("focus",state.focus);
        const place = async () => {
            if (!this.windows.has(win)) return;
            const view = win.ZoteroPane?.itemsView;
            if (view?.id === "item-tree-main-default" && !state.views.has(view)) {
                try {
                    await view._ensureSortContextReady();
                    if (!this.windows.has(win) || view.id !== "item-tree-main-default" || !view.tree) return;
                    const pref = "extensions.baidu-archive.statusColumnPlaced";
                    const prefs = view._getColumnPrefs();
                    if (Services.prefs.getBoolPref(pref, false) && prefs[this.key]) {
                        state.views.add(view);
                        return;
                    }
                    const columns = view._getColumns();
                    const title = columns.find(col => col.dataKey === "title");
                    if (!title || !columns.some(col => col.dataKey === this.key)) return;
                    const next = columns.find(col => col.ordinal > title.ordinal && col.dataKey !== this.key);
                    const ordinal = next ? (title.ordinal + next.ordinal) / 2 : title.ordinal + 0.5;
                    const changes = {...prefs, [this.key]:{...prefs[this.key], ordinal, hidden:false,
                        width: prefs[this.key]?.width || 136}};
                    view._storeColumnPrefs(changes);
                    await view._writeColumnPrefsToFile(true);
                    await view._resetColumns();
                    Services.prefs.setBoolPref(pref,true);
                    state.views.add(view);
                } catch (error) { this.Z.logError(error); }
            }
        };
        // item-tree is created asynchronously, and can initially be showing a
        // feed instead of the ordinary library whose column prefs we are placing.
        const root = win.document.getElementById("zotero-items-pane") || win.document.getElementById("zotero-items-tree");
        let placing = false;
        const schedule = () => {
            if (placing || state.timer !== null || !this.windows.has(win)) return;
            state.timer = win.setTimeout(async () => {
                state.timer = null; placing = true;
                try { await place(); } finally { placing = false; }
            }, 75);
        };
        if (root) {
            state.observer = new win.MutationObserver(schedule);
            state.observer.observe(root,{childList:true,subtree:true});
        }
        schedule();
    }

    detach(win) {
        const state = this.windows.get(win);
        if (!state) return;
        win.removeEventListener("focus",state.focus);
        state.observer?.disconnect();
        if (state.timer !== null) win.clearTimeout(state.timer);
        this.windows.delete(win);
    }

    async close() {
        this.closed = true;
        clearTimeout(this.timer);
        for (const win of this.windows.keys()) this.detach(win);
        if (this.observer) this.Z.Notifier.unregisterObserver(this.observer);
        await this.scanning?.catch(() => {});
        if (this.key) this.Z.ItemTreeManager.unregisterColumn(this.key);
    }
};
