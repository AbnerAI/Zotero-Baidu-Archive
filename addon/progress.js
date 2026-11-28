/* Visible in the Zotero window. All filenames and error messages are plain text. */
globalThis.BaiduTransferView = class BaiduTransferView {
  constructor(win, title, compactBytes, onClose) {
    this.win = win;
    this.format = compactBytes;
    this.onClose = onClose;
    this.title = title;
    this.lastChange = Date.now();
    this.started = this.lastChange;
    const doc = win.document;
    const make = (tag, parent, cls) => {
      const el = doc.createElementNS('http://www.w3.org/1999/xhtml', tag);
      if (cls) el.className = cls;
      parent.appendChild(el);
      return el;
    };
    let host = doc.getElementById('baidu-archive-transfers');
    if (!host) {
      host = make('div', doc.documentElement);
      host.id = 'baidu-archive-transfers';
      const style = make('style', host);
      style.textContent = `
        #baidu-archive-transfers { position:fixed; inset:auto 16px 16px auto; z-index:100000;
          display:grid; gap:8px; max-width:calc(100vw - 32px); max-height:calc(100vh - 32px);
          overflow:auto; pointer-events:none; color-scheme:light dark; }
        #baidu-archive-transfers section { box-sizing:border-box; width:370px; max-width:calc(100vw - 32px);
          padding:12px 15px; border:1px solid color-mix(in srgb, CanvasText 22%, transparent);
          border-radius:9px; background:Canvas; color:CanvasText; box-shadow:0 3px 15px #0003;
          font:menu; line-height:1.45; pointer-events:auto; }
        #baidu-archive-transfers header { display:flex; align-items:center; gap:12px; justify-content:space-between; }
        #baidu-archive-transfers button { font:inherit; cursor:pointer; color:LinkText; background:transparent;
          border:0; padding:2px 0 2px 8px; flex:none; }
        #baidu-archive-transfers .ba-body { margin-top:7px; }
        #baidu-archive-transfers .ba-file { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
        #baidu-archive-transfers progress { appearance:auto; display:block; width:100%; height:10px; margin:4px 0 7px; }
        #baidu-archive-transfers .ba-detail { opacity:.8; font-size:.93em; margin-top:3px; }
        #baidu-archive-transfers [hidden] { display:none !important; }
      `;
    }
    this.root = make('section', host);
    this.root.setAttribute('aria-label', title);
    const header = make('header', this.root);
    this.head = make('strong', header);
    this.head.textContent = title;
    this.toggle = make('button', header);
    this.toggle.type = 'button';
    this.toggle.textContent = '收起';
    this.toggle.setAttribute('aria-expanded','true');
    this.body = make('div', this.root, 'ba-body');
    this.waiting = make('div', this.body, 'ba-detail');
    this.waiting.hidden = true;
    this.overall = make('div', this.body);
    this.overallBar = make('progress', this.body);
    this.overallBar.setAttribute('aria-label','已处理的文件');
    this.file = make('div', this.body, 'ba-file');
    this.stage = make('div', this.body);
    this.transfer = make('progress', this.body);
    this.transfer.setAttribute('aria-label','当前文件传输进度');
    this.stats = make('div', this.body, 'ba-detail');
    this.clock = make('div', this.body, 'ba-detail');
    this.clock.setAttribute('aria-live','off');
    this.toggle.addEventListener('click', () => {
      if (this.finished) { this.destroy(); return; }
      this.body.hidden = !this.body.hidden;
      this.toggle.textContent = this.body.hidden ? '展开' : '收起';
      this.toggle.setAttribute('aria-expanded', String(!this.body.hidden));
    });
    this.timer = win.setInterval(() => this.tick(), 1000);
    this.update({stage:'queued'});
    host.scrollTop = host.scrollHeight;
  }

  setWaiting(collections, needsLogin) {
    if (this.destroyed) return;
    const names = [...new Map(collections.map(c => [c.libraryID+'/'+c.key,c.name])).values()];
    this.waiting.hidden = !names.length || (this.finished && !needsLogin);
    this.waiting.textContent = names.length ? (needsLogin ? '等待百度登录 · ' : '') + '等待归档 ' + names.length + ' 个分类 · ' + names.slice(0,3).join('、')
      + (names.length > 3 ? '…' : '') : '';
    this.waiting.title = names.join('、');
  }

  show() {
    this.root.hidden = false;
    this.body.hidden = false;
    this.toggle.textContent = this.finished ? '关闭' : '收起';
    this.toggle.setAttribute('aria-expanded','true');
  }

  tick() {
    const now = Date.now();
    const elapsed = Math.floor((now - this.started) / 1000);
    const quiet = Math.floor((now - this.lastChange) / 1000);
    this.clock.textContent = '已用 ' + Math.floor(elapsed / 60) + ' 分 ' + (elapsed % 60) + ' 秒'
      + (quiet >= 10 && !this.finished ? ' · 距上次进展 ' + quiet + ' 秒' : '');
  }

  update(s) {
    if (this.finished) return;
    const stages = { queued:'排队，等待当前操作完成', scan:'正在统计分类附件', check:'正在核对文件和云端版本',
      hash:'正在计算文件校验值', upload:'上传到百度网盘', verify:'从百度网盘下载并校验备份',
      release:'正在释放本地空间', restore:'从百度网盘恢复 PDF', publish:'正在写回原路径', done:'已处理' };
    const stage = stages[s.stage] || '正在处理';
    const stamp = [s.stage, s.index, s.fileName, s.bytes, s.completed].join('|');
    if (this.stamp !== stamp) this.lastChange = Date.now();
    this.stamp = stamp;
    const counted = Number.isInteger(s.total) && s.total > 0;
    this.overall.textContent = counted ? '已处理 ' + (s.completed || 0) + ' / ' + s.total + ' 个文件' : '';
    this.overallBar.hidden = !counted;
    if (counted) { this.overallBar.max = s.total; this.overallBar.value = s.completed || 0; }
    this.file.textContent = (s.fileName && s.index && counted ? '第 ' + s.index + ' 个 · ' : '') + (s.fileName || '');
    this.file.title = s.fileName || '';
    const transferring = ['upload','verify','restore'].includes(s.stage);
    const known = transferring && Number.isFinite(s.bytes) && s.bytes >= 0
      && Number.isFinite(s.totalBytes) && s.totalBytes > 0;
    this.transfer.hidden = !transferring;
    this.transfer.removeAttribute('value');
    let detail = '';
    if (known) {
      this.transfer.max = s.totalBytes;
      this.transfer.value = s.bytes;
      detail = ' · ' + this.format(s.bytes) + ' / ' + this.format(s.totalBytes)
        + '（' + Math.floor(100 * Math.min(1, s.bytes / s.totalBytes)) + '%）';
    } else if (s.stage === 'upload') {
      detail = ' · 等待百度返回进度';
    } else if (transferring && Number.isFinite(s.totalBytes)) {
      detail = ' · 文件大小 ' + this.format(s.totalBytes);
    }
    this.stage.textContent = stage + detail;
    this.stats.textContent = counted && Number.isFinite(s.archivedBytes)
      ? '本次已归档 ' + this.format(s.archivedBytes) + ' · 已释放 ' + this.format(s.releasedBytes || 0)
        + ' · 共用保留 ' + (s.shared || 0) + ' · 跳过 ' + (s.skipped || 0) + ' · 失败 ' + (s.failed || 0) : '';
    this.tick();
  }

  finish(headline, lines, {autoClose = false} = {}) {
    if (this.finished || this.destroyed) return;
    this.finished = true;
    this.win.clearInterval(this.timer);
    this.head.textContent = headline;
    this.file.hidden = this.transfer.hidden = this.stage.hidden = this.waiting.hidden = true;
    this.stats.textContent = lines;
    this.stats.style.whiteSpace = 'pre-line';
    this.tick();
    this.show();
    if (autoClose) this.closeTimer = this.win.setTimeout(() => this.destroy(), 10000);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.win.clearInterval(this.timer);
    this.win.clearTimeout(this.closeTimer);
    const parent = this.root.parentElement;
    this.root.remove();
    if (!parent?.querySelector('section')) parent?.remove();
    this.onClose?.(this);
  }
};

globalThis.showBaiduArchiveDetails = async function(win, core, collection, badges) {
  if (!collection) return;
  const doc = win.document;
  const existing = doc.getElementById('baidu-archive-file-details');
  existing?.close();
  const element = (tag, label) => {
    const el = doc.createElementNS('http://www.w3.org/1999/xhtml', tag);
    if (label) el.textContent = label;
    return el;
  };
  const dialog = element('dialog');
  dialog.id = 'baidu-archive-file-details';
  dialog.setAttribute('aria-label','分类归档明细');
  dialog.style.cssText = 'width:min(660px,85vw);max-height:72vh;color-scheme:light dark;border:1px solid GrayText;border-radius:9px;padding:18px;background:Canvas;color:CanvasText;font:menu;';
  const head = element('header');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;';
  const close = element('button','关闭');
  close.addEventListener('click', () => dialog.close());
  head.append(element('strong',collection.name+' · 归档明细'), close);
  const summary = element('p','正在检查本机的附件和归档记录…');
  summary.setAttribute('role','status');
  const list = element('div');
  list.style.cssText = 'max-height:53vh;overflow:auto;';
  const recent = element('section');
  const renderResult = result => {
    if (!result) return;
    const when = result.finishedAt ? ' · ' + new Date(result.finishedAt).toLocaleString() : '';
    const counters = [['已归档',result.archived],['原已仅云端',result.alreadyArchived],
      ['共用保留',result.shared],['跳过',result.skipped],['失败',result.failed]];
    const counts = counters.filter(([,count]) => Number.isFinite(count)).map(([label,count]) => label+' '+count);
    const kind = result.retryOnly
      ? (result.restoredOnly ? '最近一次重试 · 已取回附件' : '最近一次重试 · 归档失败的附件')
      : (result.restoredOnly ? '最近一次再次归档' : '最近一次归档');
    recent.replaceChildren(element('strong',kind + (result.interrupted ? '（已中断）' : '') + when));
    if (!result.fatalMessage && counts.length) recent.appendChild(element('p',counts.join(' · ')));
    if (result.fatalMessage) recent.appendChild(element('p',result.fatalMessage));
    const appendErrors = (label, failures) => {
      const errors = element('details');
      errors.appendChild(element('summary',label + '（' + failures.length + '）'));
      const items = element('ul');
      items.style.cssText = 'max-height:20vh;overflow:auto;overflow-wrap:anywhere;';
      for (const failure of failures) {
        const label = [failure.fileName,failure.key].filter(Boolean).join(' · ');
        items.appendChild(element('li',[label,failure.message].filter(Boolean).join(' — ')));
      }
      errors.appendChild(items);
      recent.appendChild(errors);
    };
    if (result.errors.length) {
      appendErrors(result.retryOnly ? '本次重试失败' : '查看失败原因', result.errors);
    } else if (result.legacy && result.failed) {
      recent.appendChild(element('p','此轮使用旧版插件，记录中只有失败数量。'));
    }
    if (result.remainingFailures?.length) {
      appendErrors('仍待重试 · 先前的失败原因', result.remainingFailures);
    }
  };
  renderResult(badges?.latestResult(collection));
  dialog.append(head,recent,summary,list);
  doc.documentElement.appendChild(dialog);
  dialog.addEventListener('close',() => dialog.remove(), {once:true});
  dialog.showModal();
  try {
    const {files} = await core.collectionDetails(collection);
    if (!dialog.isConnected) return;
    const labels = {cloud:'仅云端', restored:'已取回', shared:'共用保留',local:'本地',missing:'找不到原件',outside:'超出基目录'};
    const counts = {};
    const fragment = doc.createDocumentFragment();
    for (const file of files) {
      counts[file.status] = (counts[file.status] || 0) + 1;
      const row = element('div');
      row.style.cssText = 'display:flex;gap:14px;justify-content:space-between;padding:6px 0;border-top:1px solid color-mix(in srgb, CanvasText 15%, transparent);';
      const name = element('span',file.fileName);
      name.style.overflowWrap = 'anywhere';
      const status = element('span',(labels[file.status] || '待核对') +
        (file.shared && file.status!=='shared' ? ' · 跨分类共用' : ''));
      status.style.whiteSpace = 'nowrap';
      row.dataset.status = file.status;
      row.append(name,status);
      fragment.appendChild(row);
    }
    list.appendChild(fragment);
    summary.textContent = ['共 '+files.length+' 份外链 PDF', ...Object.entries(labels)
      .filter(([k]) => counts[k]).map(([k,label])=>label+' '+counts[k])].join(' · ');
  } catch (error) {
    summary.textContent = '读取归档明细失败：' + (error.message || String(error));
    Zotero.logError(error);
  }
};
