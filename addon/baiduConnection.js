/* Personal bdpan 3.9.0's browser authorization. All credentials belong to the
 * vendor CLI; the plugin receives only a status or a short-lived browser URL. */
globalThis.BaiduArchiveConnection = class BaiduArchiveConnection {
    constructor(backend) {
        this.backend = backend;
        this.running = null;
        this.pending = null;
        this.timeoutMS = 30000;
    }

    status() {
        // whoami is read-only and does not redeem pending browser authorizations.
        return this._invoke('status');
    }

    async setCLIPath(path) {
        try { await this.backend.setCLIPath(path); }
        catch (error) { return this._failure(error); }
        return this.status();
    }

    _failure(error) {
        if (error?.code === 'BAIDU_CLI_REQUIRED') {
            return {state:'cliRequired', reason:error.reason, message:error.message};
        }
        return {state:'error', message:'暂时无法检查百度网盘连接，请稍后重试。'};
    }

    beginAuthorization() {
        // Called only from the user's explicit consent action. Consent is never persisted.
        return this._invoke('begin');
    }

    completeAuthorization() {
        if (!this.pending) return Promise.resolve({state:'login', message:'请先连接百度网盘。'});
        if (this.pending.expiresAt <= Date.now()) {
            this.pending = null;
            return Promise.resolve({state:'expired', message:'授权链接已过期，请重新连接。'});
        }
        // Exactly one claim on user request. No repeated login request or background polling.
        return this._invoke('complete');
    }

    cancel() {
        this.pending = null;
        this.running?.stop('cancel');
    }

    _invoke(kind) {
        if (this.running) {
            if (this.running.kind === kind) return this.running.promise;
            return Promise.resolve({state:'error', message:'正在与百度网盘连接，请稍后重试。'});
        }
        const op = {kind, process:null, stopped:false};
        const interrupted = new Promise(resolve => {
            op.stop = reason => {
                if (op.stopped) return;
                op.stopped = true;
                op.process?.kill(300).catch(() => {});
                resolve(reason === 'cancel' ? {state:'login', message:'已取消连接。'}
                    : {state:'error', message:'连接百度网盘超时，请稍后重试。'});
            };
        });
        const timer = setTimeout(() => op.stop('timeout'), this.timeoutMS);
        this.running = op;
        op.promise = Promise.race([this._call(op), interrupted]).catch(error => this._failure(error)).finally(() => {
            clearTimeout(timer);
            if (this.running === op) this.running = null;
        });
        return op.promise;
    }

    async _call(op) {
        const cli = await this.backend.getCLI();
        if (op.stopped) return {state:'login'};
        const args = [op.kind === 'status' ? 'whoami' : 'login', '--json', '--no-check-update',
            '--auth-flow', 'cli', '--skill-name', 'baidu-drive', '--skill-version', 'v1.7.8',
            '--agentname', 'zotero-baidu-archive'];
        if (op.kind === 'begin') args.push('--auth-confirmed');
        const result = await this.backend.run(cli, args, undefined, process => {
            op.process = process;
            if (op.stopped) process.kill(300).catch(() => {});
        });
        if (op.stopped) return {state:'login'};
        const reply = JSON.parse(result.stdout);
        if (op.kind === 'status') {
            if (result.code !== 0 || typeof reply?.authenticated !== 'boolean' || typeof reply.has_valid_token !== 'boolean') {
                return {state:'error', message:'百度网盘未返回可确认的连接状态，请稍后重试。'};
            }
            return {state:reply.authenticated && reply.has_valid_token ? 'ready' : 'login'};
        }
        const data = reply?.data;
        if (result.code === 0 && reply.code === 0 && data?.status === 'authenticated') {
            this.pending = null;
            return {state:'ready'};
        }
        if (data?.status === 'authorization_required' && typeof data.auth_url === 'string') {
            const url = new URL(data.auth_url);
            if (url.origin !== 'https://pan.baidu.com' || url.pathname !== '/union/oauth/authorize'
                    || url.username || url.password || url.hash || data.auth_url.trim() !== data.auth_url
                    || url.searchParams.getAll('response_type').length !== 1 || url.searchParams.get('response_type') !== 'cli'
                    || url.searchParams.getAll('redirect_uri').length !== 1
                    || url.searchParams.get('redirect_uri') !== 'http://localhost:8902/baidu/oauth'
                    || !['client_id','key','state'].every(parameter => url.searchParams.has(parameter))) {
                return {state:'error', message:'百度网盘返回了无法确认的授权地址，请重新连接。'};
            }
            const expiresAt = Date.parse(data.expires_at);
            if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
                this.pending = null;
                return {state:'expired', message:'授权链接已失效，请重新连接。'};
            }
            this.pending = {url:data.auth_url, expiresAt};
            return {state:'pending', url:this.pending.url};
        }
        if (data?.status === 'confirmation_required') {
            const expired = typeof data.message === 'string' && /已过期|已失效|已撤销/.test(data.message);
            if (op.kind === 'complete' && this.pending && !expired) {
                return {state:'pending', url:this.pending.url, message:'还未确认网页授权，请在百度页面完成后再检查。'};
            }
            this.pending = null;
            return {state:expired ? 'expired' : 'login', message:'请在连接向导中确认并重新开始授权。'};
        }
        if (data?.status === 'upgrade_required') {
            return {state:'error', message:'百度网盘要求新版官方工具，请检查是否有支持该版本的插件更新。'};
        }
        // Raw CLI JSON/stderr can contain private account and authorization data.
        return {state:'error', message:'暂时无法检查百度网盘授权，请稍后重试。'};
    }
};
