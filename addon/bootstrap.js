/* global BaiduArchiveCore, BaiduArchiveBackend, BaiduArchiveCollectionBadges, BaiduArchiveStatusColumn, BaiduTransferView, showBaiduArchiveDetails, Zotero, Services, IOUtils, PathUtils */
'use strict';

const TITLE = '百度网盘附件归档';
const MENU_ID = 'baidu-archive-collection';
const QUEUE_PREF = 'extensions.baidu-archive.pendingBackups';
const SETUP_PREF = 'extensions.baidu-archive.connectionIntroSeen';
const byteCountFormat = new Intl.NumberFormat(undefined, {maximumFractionDigits: 2});
let runtime;

function formatSize(bytes) {
  const abs = Math.abs(bytes);
  const unit = abs >= 1e9 ? ['GB', 1e9]
    : abs >= 1e6 ? ['MB', 1e6]
    : abs >= 1e3 ? ['KB', 1e3] : ['B', 1];
  return `${byteCountFormat.format(bytes / unit[1])} ${unit[0]}`;
}

function progress(win, headline, message) {
  const box = new Zotero.ProgressWindow({ window: win });
  box.changeHeadline(headline);
  // addLines treats the supplied message as text, including user filenames and errors.
  box.addLines(message, '');
  box.show();
  return box;
}

function readableError(error) {
  return error?.message || String(error);
}

async function updateDisplay(action) {
  try { await action(); }
  catch (error) { Zotero.logError(error); }
}

function reportError(win, title, error) {
  Zotero.logError(error);
  const box = progress(win, title, readableError(error));
  box.startCloseTimer(12000);
}

function activeLinkedPDF(item) {
  return item && !item.deleted && item.libraryID === Zotero.Libraries.userLibraryID
    && item.isAttachment() && item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_FILE
    && (item.isPDFAttachment() || /\.pdf$/i.test(item.attachmentPath || ''));
}

function connectionNeeded(error) {
  if (error?.code === 'BAIDU_CLI_REQUIRED') {
    return {state:'cliRequired', reason:error.reason, message:error.message};
  }
  return error?.code === 'BAIDU_AUTH_REQUIRED' ? {state:'login'} : null;
}

// Keep unprocessed events across restart without scanning existing libraries on installation.
function backupQueue(core, onBackedUp, onLoginNeeded) {
  const pending = new Map();
  const keys = JSON.parse(Services.prefs.getStringPref(QUEUE_PREF, '[]'));
  for (const key of keys) pending.set(key, 0);
  let timeout;
  let running;
  let stopped = false;
  let lastError = '';
  let awaitingLogin = false;
  function persist() {
    Services.prefs.setStringPref(QUEUE_PREF, JSON.stringify([...pending.keys()]));
  }
  function schedule(delay) {
    if (stopped || awaitingLogin || !pending.size) return;
    clearTimeout(timeout);
    timeout = setTimeout(() => void flush().catch(Zotero.logError), delay);
  }
  async function process() {
    for (const [key, revision] of [...pending]) {
      if (stopped) break;
      try {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(Zotero.Libraries.userLibraryID, key);
        if (activeLinkedPDF(item)) {
          const result = await core.backupItem(item);
          if (result?.status === 'uploaded' || result?.status === 'relinked') {
            void updateDisplay(() => onBackedUp(item, result.status));
          }
        }
        if (pending.get(key) === revision) {
          pending.delete(key);
          persist();
        }
      }
      catch (error) {
        const setup = connectionNeeded(error);
        if (setup) {
          awaitingLogin = true;
          onLoginNeeded(setup);
          break;
        }
        const message = readableError(error);
        if (message !== lastError) {
          lastError = message;
          const win = Zotero.getMainWindow();
          if (win) reportError(win, '自动备份待重试，本地原件已保留', error);
          else Zotero.logError(error);
        }
      }
    }
    if (!pending.size) lastError = '';
  }
  function flush() {
    if (!running) {
      clearTimeout(timeout);
      running = process().finally(() => {
        running = undefined;
        schedule(60000);
      });
    }
    return running;
  }
  if (pending.size) schedule(1800);
  return {
    async notify(event, type, ids) {
      if (stopped || type !== 'item' || !['add', 'modify'].includes(event)) return;
      const items = await Zotero.Items.getAsync(ids);
      if (stopped) return;
      let queued = false;
      for (const item of items) {
        if (!activeLinkedPDF(item)) continue;
        pending.set(item.key, (pending.get(item.key) || 0) + 1);
        queued = true;
      }
      if (queued) {
        persist();
        schedule(1800);
      }
    },
    flush,
    resume() {
      awaitingLogin = false;
      // A prior flush may still be finishing while an existing login is detected.
      return Promise.resolve(running).then(() => pending.size && !stopped ? flush() : undefined);
    },
    stop() {
      stopped = true;
      clearTimeout(timeout);
      return running;
    }
  };
}

async function migrate(state, win, restore) {
  if (state.migrationJob) return state.migrationJob;
  const run = async () => {
    let selected;
    if (restore) {
      const choices = await state.migration.candidates();
      const foreign = choices.filter(choice => choice.data.device !== state.migration.device());
      const candidates = foreign.length ? foreign : choices;
      if (candidates.length > 1) {
        const index = {};
        const labels = candidates.map(({data}) => new Date(data.created).toLocaleString() + ' · ' + data.entries.length + ' 个附件 · ' + data.device.slice(0,8));
        if (!Services.prompt.select(win, '接续附件归档', '选择旧机生成的迁移清单', labels, index)) return;
        selected = candidates[index.value].file;
      } else selected = candidates[0]?.file;
    }
    const title = restore ? '从附件目录接续归档' : '准备换机';
    const view = new BaiduTransferView(win, title, formatSize);
    state.restoreViews.add(view);
    try {
      const report = restore ? await state.migration.restore(s => view.update(s), selected)
        : await state.migration.prepare(s => view.update(s));
      if (restore) {
        await updateDisplay(() => state.column.refresh());
        await updateDisplay(() => state.badges.refresh());
        const problems = report.missing + report.conflicts + report.unmatched;
        view.finish('换机清单已核对', '本机 ' + report.local + ' · 仅云端 ' + report.cloud
          + ' · 缺少本地文件 ' + report.missing + ' · 冲突 ' + report.conflicts + ' · 未匹配 ' + report.unmatched
          + (problems ? '\n请核对原 Zotero 文献库、附件基目录及文件复制情况，再重试。' : ''), {autoClose:!problems});
      } else {
        view.finish('换机清单已写入附件目录', '已记录 ' + report.total + ' 个附件，目录外或无法确认的附件 ' + report.ignored
          + ' 个。复制整个附件基目录到新机，恢复原 Zotero 文献库并选择新基目录，再到工具菜单接续归档。');
      }
    } catch (error) { view.finish(title + '未完成', readableError(error)); throw error; }
    finally { state.restoreViews.delete(view); }
  };
  state.migrationJob = run().finally(() => { state.migrationJob = null; });
  return state.migrationJob;
}

function attachWindow(state, win) {
  const pane = win.ZoteroPane;
  if (!pane || state.windows.has(win)) return;
  void updateDisplay(() => state.badges.attach(win));
  void updateDisplay(() => state.column.attach(win));
  const previous = pane.viewAttachment;
  const toolsPopup = win.document.getElementById('menu_ToolsPopup');
  const connectItem = toolsPopup && win.document.createXULElement('menuitem');
  const openConnection = () => {
    if (state.enabled) void updateDisplay(() => state.connectionView.show(win));
  };
  if (connectItem) {
    // macOS can dispatch command after popuphidden. Keep this command listener
    // and its node alive until this window closes or the plugin is disabled.
    connectItem.id = 'baidu-archive-connection-menu';
    connectItem.setAttribute('label', '连接百度网盘…');
    connectItem.addEventListener('command', openConnection);
    toolsPopup.appendChild(connectItem);
  }
  const migrationItems = [];
  if (toolsPopup) {
    for (const [id,label,restore] of [
      ['prepare','准备换机：更新附件目录中的迁移清单…',false],
      ['restore','从已复制的附件目录接续归档…',true]
    ]) {
      const entry = win.document.createXULElement('menuitem');
      entry.id = 'baidu-archive-migration-' + id;
      entry.setAttribute('label',label);
      entry.addEventListener('command', () => {
        if (state.enabled) migrate(state,win,restore).catch(e => reportError(win,'附件迁移',e));
      });
      toolsPopup.appendChild(entry);
      migrationItems.push(entry);
    }
  }
  async function viewAttachment(ids, ...args) {
    if (!state.enabled) return previous.call(this, ids, ...args);
    const held = [];
    try {
      for (const id of Array.isArray(ids) ? ids : [ids]) {
        const item = await Zotero.Items.getAsync(id);
        if (!activeLinkedPDF(item)) continue;
        held.push(item.id);
        const holds = state.env.openingItems.get(item.id) || 0;
        state.env.openingItems.set(item.id, holds + 1);
        let view;
        try {
          const restored = await state.core.ensureLocal(item, update => {
            if (!view) {
              view = new BaiduTransferView(win, '从百度网盘恢复 PDF', formatSize);
              state.restoreViews.add(view);
            }
            view.update(update);
          });
          if (restored) {
            void updateDisplay(() => state.column.refresh());
            await updateDisplay(() => state.badges.restore(item));
            if (view) view.finish('PDF 已恢复', '已通过完整校验，正在打开原附件。');
          }
        }
        catch (error) {
          if (view) view.finish('附件恢复失败', readableError(error));
          else reportError(win, '附件恢复失败', error);
          const setup = connectionNeeded(error);
          if (setup) void updateDisplay(() => state.connectionView.show(win, setup));
          return;
        }
        finally {
          if (view) win.setTimeout(() => {
            if (state.restoreViews.delete(view)) view.destroy();
          }, 10000);
        }
      }
      return await previous.call(this, ids, ...args);
    }
    finally {
      for (const id of held) {
        const holds = state.env.openingItems.get(id);
        if (holds === 1) state.env.openingItems.delete(id);
        else state.env.openingItems.set(id, holds - 1);
      }
    }
  }
  if (typeof previous === 'function') pane.viewAttachment = viewAttachment;
  state.windows.set(win, () => {
    connectItem?.removeEventListener('command', openConnection);
    connectItem?.remove();
    for (const entry of migrationItems) entry.remove();
    if (pane.viewAttachment === viewAttachment) pane.viewAttachment = previous;
  });
  if (!state.checkedSetup && !Services.prefs.getBoolPref(SETUP_PREF,false)) {
    state.checkedSetup = true;
    void updateDisplay(async () => {
      const status = await state.connection.status();
      if (!state.enabled) return;
      if (status.state === 'login' || status.state === 'cliRequired') {
        const target = win.closed ? Zotero.getMainWindow() : win;
        if (!target) return;
        await state.connectionView.show(target, status, {invite:true});
      }
      if (['cliRequired','login','ready'].includes(status.state)) Services.prefs.setBoolPref(SETUP_PREF,true);
    });
  }
}

function selectedCollection(context) {
  const rows = context.collectionTreeRows;
  if (rows.length !== 1 || !rows[0].isCollection()) return null;
  const collection = rows[0].ref;
  return collection.libraryID === Zotero.Libraries.userLibraryID ? collection : null;
}

function matchingArchive(state, collection, restoredOnly, retryOnly = false) {
  if (!collection) return null;
  return [state.currentArchiveJob, ...state.waitingArchives].find(job => job
    && job.collection.libraryID === collection.libraryID && job.collection.key === collection.key
    && Boolean(job.retryKeys) === retryOnly && (retryOnly || job.restoredOnly === Boolean(restoredOnly)));
}

function updateArchiveQueue(state) {
  const collections = state.waitingArchives.map(job => job.collection);
  const waitingForLogin = state.archiveNeedsLogin && state.archiveSetup?.state !== 'cliRequired';
  state.badges.setWaiting(collections, waitingForLogin);
  state.archiveView?.setWaiting(collections, waitingForLogin);
}

function pauseArchivesForLogin(state, win, setup) {
  if (!state.enabled) return;
  state.archiveNeedsLogin = true;
  state.archiveSetup = setup;
  updateArchiveQueue(state);
  void updateDisplay(() => state.connectionView.show(win,setup));
}

function resumeArchiveQueue(state) {
  if (!state.enabled || !state.archiveNeedsLogin) return;
  state.archiveNeedsLogin = false;
  state.archiveSetup = null;
  updateArchiveQueue(state);
  startNextArchive(state);
}

function archiveFromMenu(state, collection, win, options = {}) {
  if (!state.enabled || !collection) return null;
  const retryOnly = options.retryOnly === true;
  const existing = matchingArchive(state,collection,options.restoredOnly,retryOnly);
  if (existing) {
    state.archiveView?.show();
    if (state.archiveNeedsLogin) void updateDisplay(() => state.connectionView.show(win,state.archiveSetup));
    return existing.promise;
  }
  const retry = retryOnly ? state.badges.retryableFailures(collection) : null;
  if (retryOnly && !retry?.keys.length) return null;
  const scope = retryOnly ? `仅重试失败清单中的 ${retry.keys.length} 个附件。` : options.restoredOnly
    ? '仅重新归档从云端取回的附件。此后新增的本地 PDF 会保留。'
    : '归档范围包括子分类。';
  const isQueued = Boolean(state.currentArchiveJob || state.archiveNeedsLogin);
  const action = isQueued ? '加入归档队列' : '归档到百度网盘';
  const timing = (state.archiveNeedsLogin ? '恢复百度网盘连接后队列会继续。' : '')
    + (isQueued ? '轮到时按当时的分类成员核对附件。退出 Zotero 会清空等待队列。' : '');
  if (!win.confirm(`将“${collection.name}”${action}？\n\n` + scope + timing
      + '仅在云端副本通过校验后释放本地空间，其他在用分类共用的文件会留在本机。')) return null;
  if (!state.enabled) return null;
  const queuedDuringConfirmation = matchingArchive(state,collection,options.restoredOnly,retryOnly);
  if (queuedDuringConfirmation) return queuedDuringConfirmation.promise;
  const job = {collection, win, restoredOnly:retryOnly ? retry.restoredOnly : Boolean(options.restoredOnly)};
  if (retryOnly) job.retryKeys = [...retry.keys];
  job.promise = new Promise((resolve,reject) => {job.resolve = resolve; job.reject = reject;});
  state.waitingArchives.push(job);
  if (state.archiveNeedsLogin) pauseArchivesForLogin(state,win,state.archiveSetup);
  else if (state.currentArchiveJob) updateArchiveQueue(state);
  else startNextArchive(state);
  return job.promise;
}

// A local upgrade can interrupt a pre-approved queue after the active PDF is safe.
// Completion acknowledgements are persisted in the original submission order.
function resumePausedUpgrade(state, win = Zotero.getMainWindow()) {
  if (state.upgradeResume) return state.upgradeResume;
  if (!win || !state.enabled) return Promise.resolve();
  const file = PathUtils.join(state.core.folder,'paused-queue-v1.json');
  const run = async () => {
    if (!await IOUtils.exists(file)) return;
    const receipt = await IOUtils.readJSON(file);
    if (receipt.version !== 1 || receipt.state !== 'paused') return;
    const jobs = receipt.resume;
    if (!Array.isArray(jobs) || jobs.some(j => !j || j.libraryID !== Zotero.Libraries.userLibraryID
      || !/^[A-Z0-9]{8}$/.test(j.collectionKey) || typeof j.restoredOnly !== 'boolean'
      || ('retryKeys' in j && (!Array.isArray(j.retryKeys) || !j.retryKeys.length
        || new Set(j.retryKeys).size !== j.retryKeys.length || j.retryKeys.some(k => typeof k !== 'string' || !/^[A-Z0-9]{8}$/.test(k)))))) {
      throw new Error('已暂停的分类队列无法验证，已保留记录。');
    }
    const submitted = [];
    for (const spec of jobs) {
      const collection = await Zotero.Collections.getByLibraryAndKeyAsync(spec.libraryID,spec.collectionKey);
      if (!state.enabled) return;
      if (!collection || collection.deleted) { submitted.push(null); continue; }
      const scheduled = [state.currentArchiveJob,...state.waitingArchives];
      let job = scheduled.find(j => j && j.collection.key === collection.key && j.collection.libraryID === collection.libraryID
        && j.restoredOnly === spec.restoredOnly && (spec.retryKeys
          ? j.retryKeys?.length === spec.retryKeys.length && spec.retryKeys.every(key => j.retryKeys.includes(key))
          : !j.retryKeys));
      if (!job) {
        job = {collection,win,restoredOnly:spec.restoredOnly};
        if (spec.retryKeys) job.retryKeys = [...spec.retryKeys];
        job.promise = new Promise((resolve,reject) => {job.resolve=resolve;job.reject=reject;});
        state.waitingArchives.push(job);
      }
      submitted.push(job.promise);
    }
    updateArchiveQueue(state);
    startNextArchive(state);
    for (const promise of submitted) {
      const report = promise && await promise;
      if (!state.enabled || report?.cancelled || report?.requiredCLI || report?.needsAuthorization) return;
      jobs.shift();
      if (!jobs.length) receipt.state = 'completed';
      await IOUtils.writeJSON(file,receipt,{tmpPath:file+'.tmp',flush:true});
    }
  };
  state.upgradeResume = run().finally(() => {state.upgradeResume=null;});
  return state.upgradeResume;
}

function startNextArchive(state) {
  if (!state.enabled || state.archiveNeedsLogin || state.currentArchiveJob || !state.waitingArchives.length) return;
  const job = state.waitingArchives.shift();
  state.currentArchiveJob = job;
  state.activeArchive = job.promise;
  void (async () => {
    try { job.resolve(await runArchiveJob(state, job)); }
    catch (error) { job.reject(error); }
    finally {
      state.currentArchiveJob = null;
      state.activeArchive = null;
      startNextArchive(state);
    }
  })();
}

function cancelWaitingArchives(state) {
  state.archiveNeedsLogin = false;
  state.archiveSetup = null;
  for (const job of state.waitingArchives.splice(0)) job.resolve({cancelled:true});
  updateArchiveQueue(state);
}

async function runArchiveJob(state, job) {
  let collection = job.collection;
  const {restoredOnly} = job;
  const options = {restoredOnly, shouldStop:() => !state.enabled};
  if (job.retryKeys) options.retryKeys = [...job.retryKeys];
  const win = job.win.closed ? Zotero.getMainWindow() : job.win;
  if (!win) {
    updateArchiveQueue(state);
    return {cancelled:true};
  }
  const activity = new BaiduTransferView(win, (job.retryKeys ? '重试失败附件 · ' : '归档 · ') + collection.name, formatSize, closed => {
    state.archiveCards.delete(closed);
    if (state.archiveView === closed) state.archiveView = null;
  });
  state.archiveCards.add(activity);
  state.archiveView = activity;
  state.lastResult = null;
  updateArchiveQueue(state);
  const finish = (headline, message) => activity.finish(headline, message, {autoClose:true});
  try {
    const live = await Zotero.Collections.getByLibraryAndKeyAsync(collection.libraryID, collection.key);
    if (!live || live.deleted || live.id !== collection.id) {
      finish('已跳过 · '+collection.name, '排队期间分类已被移除。');
      return {cancelled:true};
    }
    collection = live;
    if (!state.enabled) {
      finish('归档已停止 · '+collection.name, '此分类的归档已停止。');
      return {cancelled:true};
    }
    if (job.retryKeys) {
      const retry = state.badges.retryableFailures(collection, restoredOnly);
      const pending = new Set(retry?.restoredOnly === restoredOnly ? retry.keys : []);
      options.retryKeys = job.retryKeys.filter(key => pending.has(key));
      if (!options.retryKeys.length) {
        finish('重试已结束 · '+collection.name, '本次选定的范围内没有待重试附件。');
        return {resolvedKeys:[],errors:[]};
      }
    }
    await updateDisplay(() => state.badges.start(collection));
    let released = 0;
    const report = await state.core.archiveCollection(collection, update => {
      activity.update(update);
      if (update.archived > released) {
        released = update.archived;
        void updateDisplay(() => state.column.refresh());
      }
    }, options);
    state.lastResult = report;
    const lines = [
      `本次已归档 ${formatSize(report.archivedBytes)}（${report.archived} 个文件）`,
      `原已仅云端 ${report.alreadyArchived || 0} 个，共用保留 ${report.shared} 个，跳过 ${report.skipped} 个`,
      `已移除本地文件占用 ${formatSize(report.bytes)}`
    ];
    if (Number.isFinite(report.observedFreeBytes)) lines.push(`实测可用空间变化 ${formatSize(report.observedFreeBytes)}`);
    if (report.errors.length) {
      lines.push(`失败 ${report.errors.length} 个。首个错误：${report.errors[0].message}`, '右键分类可查看归档明细，或选择「只重试失败的附件」。');
      for (const failure of report.errors) Zotero.logError(new Error(`${failure.key} ${failure.message}`));
    }
    const headline = report.cancelled ? '归档已停止' : report.errors.length || report.skipped ? '部分归档' : '归档完成';
    const setup = report.requiredCLI || (report.needsAuthorization ? {state:'login'} : null);
    if (setup) lines.push('恢复百度网盘连接后，队列中的其他分类会继续。本分类可在右键菜单中重试。');
    finish(headline+' · '+collection.name, lines.join('\n'));
    if (setup) pauseArchivesForLogin(state, win, setup);
    await updateDisplay(() => state.badges.finish(collection, report, options));
    void updateDisplay(() => state.column.refresh());
    return report;
  } catch (error) {
    finish('归档失败 · '+collection.name, readableError(error) + '\n可在分类右键菜单的「查看分类归档明细」中回看。');
    const setup = connectionNeeded(error);
    if (setup) pauseArchivesForLogin(state, win, setup);
    await updateDisplay(() => state.badges.finish(collection, null, {...options,error}));
    throw error;
  }
}

async function startup({ id, rootURI }) {
  await Zotero.initializationPromise;
  for (const file of ['backend.js', 'core.js', 'progress.js', 'collectionBadges.js', 'statusColumn.js',
    'baiduConnection.js', 'connectionView.js', 'migration.js']) {
    Services.scriptloader.loadSubScriptWithOptions(rootURI + file, {
      target: globalThis, ignoreCache: true
    });
  }
  const backend = new BaiduArchiveBackend(rootURI);
  const env = { Zotero, IOUtils, PathUtils, backend, openingItems: new Map() };
  const core = new BaiduArchiveCore(env);
  await core.init();
  const badges = new BaiduArchiveCollectionBadges({ Zotero, IOUtils, PathUtils, core, formatSize });
  await updateDisplay(() => badges.init());
  const column = new BaiduArchiveStatusColumn({ Zotero, IOUtils, PathUtils, core });
  await updateDisplay(() => column.init(id));
  const connection = new BaiduArchiveConnection(backend);
  const connectionView = new BaiduArchiveConnectionView({
    connection, openURL: url => Zotero.launchURL(url),
    onReady() {
      if (!state.enabled) return;
      Services.prefs.setBoolPref(SETUP_PREF,true);
      resumeArchiveQueue(state);
      void state.resumePausedUpgrade().catch(error => Zotero.logError(error));
      void queue.resume().catch(error => Zotero.logError(error));
    }
  });
  const queue = backupQueue(core, async (item, status) => {
    await column.refresh(item);
    if (status === 'relinked') await badges.refresh();
  }, setup => {
    const win = Zotero.getMainWindow();
    if (win && state.enabled) void updateDisplay(() => connectionView.show(win, setup, {invite:true}));
  });
  const state = {
    backend, env, core, queue, badges, column, connection, connectionView,
    enabled: true, windows: new Map(), restoreViews: new Set(),
    activeArchive: null, lastResult: null, currentArchiveJob: null, waitingArchives: [], archiveCards: new Set(), archiveNeedsLogin: false,
    archiveFromMenu: (collection, win = Zotero.getMainWindow(), options = {}) => archiveFromMenu(state, collection, win, options)
  };
  state.resumePausedUpgrade = () => resumePausedUpgrade(state);
  state.migration = new BaiduArchiveMigration(core);
  core.onLedgerSaved = () => state.migration.schedule();
  state.migration.schedule();
  runtime = state;
  state.menuID = Zotero.MenuManager.registerMenu({
    menuID: MENU_ID,
    pluginID: id,
    target: 'main/library/collection',
    menus: [{
      menuType: 'menuitem',
      onShowing(_event, context) {
        context.menuElem.id = MENU_ID;
        context.menuElem.setAttribute('label', '归档到百度网盘并释放本地空间…');
        context.setVisible(Boolean(selectedCollection(context)));
        const job = matchingArchive(state,selectedCollection(context),false);
        if (job && state.archiveNeedsLogin) context.menuElem.setAttribute('label','连接百度网盘以继续归档队列…');
        else if (job) context.menuElem.setAttribute('label',job === state.currentArchiveJob ? '查看当前归档进度…' : '查看归档队列…');
        else if (state.activeArchive || state.archiveNeedsLogin) context.menuElem.setAttribute('label','加入归档队列并释放本地空间…');
        context.setEnabled(true);
      },
      onCommand(event, context) {
        const result = state.archiveFromMenu(selectedCollection(context), event.target.ownerGlobal);
        if (result) result.catch(Zotero.logError);
      }
    }, {
      menuType: 'menuitem',
      onShowing(_event, context) {
        context.menuElem.id = 'baidu-archive-restored';
        context.menuElem.setAttribute('label','再次归档已取回的附件…');
        const collection = selectedCollection(context);
        context.setVisible(Boolean(collection && state.badges.hasArchive(collection)));
        const job = matchingArchive(state,collection,true);
        if (job && state.archiveNeedsLogin) context.menuElem.setAttribute('label','连接百度网盘以继续归档队列…');
        else if (job) context.menuElem.setAttribute('label',job === state.currentArchiveJob ? '查看当前再次归档进度…' : '查看再次归档队列…');
        else if (state.activeArchive || state.archiveNeedsLogin) context.menuElem.setAttribute('label','将已取回的附件加入归档队列…');
        context.setEnabled(true);
      },
      onCommand(event, context) {
        const task = state.archiveFromMenu(selectedCollection(context), event.target.ownerGlobal, {restoredOnly:true});
        if (task) task.catch(Zotero.logError);
      }
    }, {
      menuType: 'menuitem',
      onShowing(_event, context) {
        const collection = selectedCollection(context);
        const job = matchingArchive(state,collection,false,true);
        const pending = collection && state.badges.retryableFailures(collection);
        context.menuElem.id = 'baidu-archive-retry-failed';
        context.setVisible(Boolean(job || pending?.keys.length));
        const label = job ? (job === state.currentArchiveJob ? '查看失败附件重试进度…' : '查看失败附件重试队列…')
          : `只重试失败的附件（${pending?.keys.length || 0}）…`;
        context.menuElem.setAttribute('label',label);
        context.setEnabled(true);
      },
      onCommand(event, context) {
        const result = state.archiveFromMenu(selectedCollection(context),event.target.ownerGlobal,{retryOnly:true});
        if (result) result.catch(Zotero.logError);
      }
    }, {
      menuType: 'menuitem',
      onShowing(_event, context) {
        context.menuElem.id = 'baidu-archive-details';
        context.menuElem.setAttribute('label','查看分类归档明细…');
        context.setVisible(Boolean(selectedCollection(context)));
      },
      onCommand(event, context) {
        showBaiduArchiveDetails(event.target.ownerGlobal, state.core, selectedCollection(context), state.badges).catch(Zotero.logError);
      }
    }]
  });
  state.observer = Zotero.Notifier.registerObserver(queue, ['item'], id, 120);
  for (const win of Zotero.getMainWindows()) attachWindow(state, win);
  Zotero.BaiduArchive = state;
  void state.resumePausedUpgrade().catch(error => Zotero.logError(error));
}

function onMainWindowLoad({ window }) {
  if (runtime) attachWindow(runtime, window);
}

function onMainWindowUnload({ window }) {
  runtime?.connectionView.detach(window);
  runtime?.column.detach(window);
  runtime?.badges.detach(window);
  runtime?.windows.get(window)?.();
  runtime?.windows.delete(window);
}

async function shutdown() {
  const state = runtime;
  if (!state) return;
  state.enabled = false;
  cancelWaitingArchives(state);
  if (state.menuID) Zotero.MenuManager.unregisterMenu(state.menuID);
  Zotero.Notifier.unregisterObserver(state.observer);
  for (const detach of state.windows.values()) detach();
  state.windows.clear();
  if (Zotero.BaiduArchive === state) delete Zotero.BaiduArchive;
  state.migration.close();
  state.core.onLedgerSaved = null;
  await Promise.allSettled([state.queue.stop(), state.activeArchive, state.migrationJob]);
  state.connectionView.close();
  for (const view of state.archiveCards) view.destroy();
  for (const view of state.restoreViews) view.destroy();
  state.restoreViews.clear();
  await state.column.close();
  await state.badges.close();
  await state.core.close();
  state.backend.close?.();
  runtime = undefined;
}

function install() {}
function uninstall() {}
