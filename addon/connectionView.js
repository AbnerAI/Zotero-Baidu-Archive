/* Nonmodal Baidu sign-in guide. The official CLI manages credentials and its
 * browser challenge. This view only displays a fixed set of local messages. */
globalThis.BaiduArchiveConnectionView = class BaiduArchiveConnectionView {
    constructor({connection, onReady, openURL, pickCLI}) {
        this.connection = connection;
        this.onReady = onReady || (() => {});
        this.openURL = openURL || (url => Zotero.launchURL(url));
        this.pickCLI = pickCLI || (async win => {
            const {FilePicker} = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
            const picker = new FilePicker();
            picker.init(win, "选择已安装的百度网盘工具 bdpan", picker.modeOpen);
            picker.appendFilters(picker.filterAll);
            return await picker.show() === picker.returnOK ? picker.file : null;
        });
    }

    show(win, initialStatus, {invite = false} = {}) {
        const existing = this.session;
        if (existing?.root.isConnected) {
            if (initialStatus?.state === "cliRequired" && !existing.busy) this._showCLI(existing, initialStatus);
            if (!invite) {
                existing.win.focus();
                if (existing.state === "invite" || (initialStatus?.state === "login" && existing.state === "ready")) {
                    existing.readySignalled = false;
                    this._render(existing,"login");
                }
                existing.primary?.focus();
            }
            return existing.root;
        }
        this.close();
        const doc = win.document;
        const el = (name, parent) => {
            const n = doc.createElementNS("http://www.w3.org/1999/xhtml",name);
            if (parent) parent.appendChild(n);
            return n;
        };
        const root = el("section",doc.documentElement);
        root.id = "baidu-archive-connection";
        root.setAttribute("role","dialog");
        root.setAttribute("aria-modal","false");
        root.setAttribute("aria-labelledby","baidu-archive-connection-title");
        const style = el("style",root);
        style.textContent = `
            #baidu-archive-connection { position:fixed; inset:52px 18px auto auto; z-index:100001;
                width:360px; box-sizing:border-box; max-width:calc(100vw - 36px); max-height:75vh; overflow:auto;
                padding:16px; border:1px solid color-mix(in srgb,CanvasText 25%,transparent); border-radius:9px;
                background:Canvas; color:CanvasText; color-scheme:light dark; box-shadow:0 4px 16px #0003;
                font:menu; line-height:1.5; }
            #baidu-archive-connection h2 { margin:0; font-size:1.12em; }
            #baidu-archive-connection p { margin:8px 0; white-space:pre-line; }
            #baidu-archive-connection .actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin-top:13px; }
            #baidu-archive-connection button { font:inherit; padding:4px 10px; cursor:pointer; }
            #baidu-archive-connection button:focus-visible { outline:2px solid AccentColor; outline-offset:2px; }`;
        const title = el("h2",root);
        title.id = "baidu-archive-connection-title";
        title.textContent = "连接百度网盘";
        const help = el("p",root);
        const status = el("p",root);
        status.setAttribute("role","status");
        status.setAttribute("aria-live","polite");
        const actions = el("div",root);
        actions.className = "actions";
        const s = {win,root,help,status,actions,el,token:0,state:"",consented:false,readySignalled:false};
        this.session = s;
        root.addEventListener("keydown", event => {
            if (event.key === "Escape") { event.stopPropagation(); this.close(); }
        });
        s.unload = () => this.detach(win);
        win.addEventListener("unload",s.unload,{once:true});
        if (initialStatus?.state === "cliRequired") {
            this._showCLI(s, initialStatus);
        } else if (initialStatus) {
            const initial = initialStatus.state;
            this._render(s,initial === "ready" ? "ready" : initial === "login" ? (invite ? "invite":"login") : "error",
                this._safeMessage(initialStatus));
        } else {
            void this._run(s,"status");
        }
        if (!invite) s.primary?.focus();
        return root;
    }

    _safeMessage(result) {
        // The backend emits curated diagnostic text. Refuse secrets, links, raw
        // structured CLI responses and unbounded messages even from a new CLI.
        const m = result?.message;
        return typeof m === "string" && m.length <= 190 && !/(?:https?:|:\/\/|bearer |token|secret|auth_url|[{}]|[a-zA-Z0-9+/=_-]{32,})/i.test(m) ? m : "";
    }

    _showCLI(s, result) {
        s.cliReason = result.reason;
        s.readySignalled = false;
        s.consented = false;
        this._render(s, "cliRequired", this._safeMessage(result));
    }

    _render(s,state,extra = "") {
        if (this.session !== s) return;
        const invite = state === "invite";
        s.state = state;
        s.root.dataset.state = state;
        s.actions.replaceChildren();
        s.primary = null;
        const add = (id, text, fn) => {
            const b = s.el("button",s.actions);
            b.type = "button";
            b.dataset.action = id;
            b.textContent = text;
            b.addEventListener("click",fn);
            if (!s.primary) s.primary = b;
        };
        const dismiss = text => add("dismiss",text,() => this.close());
        const run = method => () => { void this._run(s,method); };
        s.help.textContent = "";
        s.status.textContent = "";
        if (invite) {
            s.help.textContent = "连接后，新加入的外链 PDF 可以自动备份到百度网盘。";
            add("setup","连接百度网盘",() => { this._render(s,"login"); s.primary?.focus(); });
            dismiss("稍后");
        } else if (state === "cliRequired") {
            const supported = s.cliReason !== "platform";
            const windows = globalThis.Zotero?.isWin && supported;
            s.help.textContent = windows
                ? "从百度下载 Windows x64 版 bdpan 3.9.0，解压后点「选择 bdpan.exe」选取其中的程序。"
                : supported ? "本插件使用百度官方工具 bdpan 3.9.0。请安装与 Zotero 架构对应的 macOS 版本，然后回到这里点「重新检查」。"
                : "此版本支持 Windows x64 和 macOS（Intel 或 Apple Silicon）版 Zotero。";
            s.status.textContent = extra || (supported ? "尚未找到可用的百度网盘工具。" : "此设备与当前版本不兼容。");
            add("install-guide",windows ? "从百度下载 Windows 工具" : "打开百度官方安装说明",async () => {
                try {
                    await this.openURL(windows
                        ? "https://issuecdn.baidupcs.com/issue/netdisk/ai-bdpan/win/3.9.0/bdpan-3.9.0-windows-amd64.zip"
                        : "https://github.com/baidu-netdisk/bdpan-storage/blob/68cf5c7ba3246036ca350af96d4123de459c22b3/skills/baidu-drive/SKILL.md#安装");
                } catch (_) {
                    if (this.session === s) s.status.textContent = "安装说明未能打开，请检查浏览器后重试。";
                }
            });
            if (supported) add("choose-cli",windows ? "选择 bdpan.exe" : "选择已安装的 bdpan",run("setCLIPath"));
            add("check","重新检查",run("status"));
            dismiss("关闭");
        } else if (state === "login" || state === "expired") {
            s.help.textContent = "已检测到可用的百度个人工具。继续后，请在百度官方页面登录并确认授权。插件会使用“我的应用数据 / bdpan”中的归档目录上传和取回 PDF。";
            s.status.textContent = state === "expired" ? "上一次授权链接已过期，请重新获取。" : "请在自己的可信设备上完成授权。";
            add("authorize","打开百度官方授权页",run("beginAuthorization"));
            dismiss("取消");
        } else if (state === "pending") {
            s.help.textContent = "请在百度官方页面完成登录和授权。看到成功提示后，回到 Zotero 检查连接。";
            s.status.textContent = extra || "正在等待你完成网页授权。";
            add("complete","我已完成授权，检查连接",run("completeAuthorization"));
            add("renew","重新获取授权页",run("beginAuthorization"));
            dismiss("取消");
        } else if (state === "ready") {
            s.help.textContent = "已连接百度网盘。";
            s.status.textContent = s.consented ? "待备份的附件会继续上传，排队的分类将继续归档。因连接中断而未完成的分类可在右键菜单中重试。" :
                "可以在分类右键菜单中归档附件；双击仅存云端的论文可以取回 PDF。";
            dismiss("完成");
        } else if (state === "busy") {
            s.status.textContent = extra || "正在检查连接…";
            dismiss("取消");
        } else {
            s.status.textContent = extra || "暂时无法检查连接。请确认网络可用后重试。";
            if (s.lastAction === "completeAuthorization") add("complete","重试授权检查",run("completeAuthorization"));
            if (s.lastAction === "beginAuthorization") add("renew","重新获取授权页",run("beginAuthorization"));
            add("check","重新检查连接",run("status"));
            dismiss("关闭");
        }
    }

    async _run(s, method) {
        if (this.session !== s || s.busy) return;
        const ticket = ++s.token;
        s.busy = true;
        s.lastAction = method;
        if (method === "beginAuthorization") s.consented = true;
        const previousStatus = s.status.textContent;
        this._render(s,"busy",method === "beginAuthorization" ? "正在获取百度官方授权页…" :
            method === "setCLIPath" ? "请选择已安装的 bdpan 文件。" : "正在检查连接…");
        try {
            let result;
            if (method === "setCLIPath") {
                const path = await this.pickCLI(s.win);
                if (this.session !== s || ticket !== s.token) return;
                if (!path) {
                    this._render(s,"cliRequired",previousStatus);
                    return;
                }
                result = await this.connection.setCLIPath(path);
            } else {
                result = await this.connection[method]();
            }
            if (this.session !== s || ticket !== s.token) return;
            if (result?.state === "cliRequired") {
                this._showCLI(s, result);
            } else if (result?.state === "ready") {
                this._render(s,"ready");
                if (!s.readySignalled) {
                    s.readySignalled = true;
                    try { await this.onReady(); } catch (_) {
                        if (this.session === s) s.status.textContent = "连接已成功。请从分类右键菜单重试未完成的归档。";
                    }
                }
            } else if (result?.state === "pending" && s.consented) {
                if (method === "beginAuthorization") {
                    // beginAuthorization already applied the official endpoint allowlist.
                    const uri = new s.win.URL(result.url);
                    if (uri.protocol !== "https:" || uri.username || uri.password
                            || uri.port || uri.hostname !== "pan.baidu.com" || uri.pathname !== "/union/oauth/authorize") {
                        this._render(s,"error","未能验证百度官方授权页，请重新检查连接。");
                        return;
                    }
                    await this.openURL(result.url);
                    if (this.session !== s || ticket !== s.token) return;
                }
                this._render(s,"pending",method === "completeAuthorization" ? "授权尚未完成。请确认百度网页已显示授权成功。" : "");
            } else if (result?.state === "expired" || result?.state === "login") {
                this._render(s,result.state);
            } else this._render(s,"error",this._safeMessage(result));
        } catch (_) {
            if (this.session === s && ticket === s.token) {
                this._render(s,"error","暂时无法连接百度网盘。请检查网络或重新打开连接向导。");
            }
        } finally {
            s.busy = false;
        }
    }

    detach(win) {
        if (this.session?.win === win) this.close();
    }

    close() {
        const s = this.session;
        if (!s) return;
        this.session = null;
        ++s.token;
        s.win.removeEventListener("unload",s.unload);
        s.root.remove();
        if (s.consented && !s.readySignalled) this.connection.cancel();
    }
};
