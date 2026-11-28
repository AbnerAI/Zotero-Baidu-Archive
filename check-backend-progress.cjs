const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
require("./addon/backend.js");

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const b = () => Object.create(BaiduArchiveBackend.prototype);

test("download reports sampled bytes and the finished file; failures cannot send later events", async () => {
    const backend = b();
    const remote = backend.pathForDigest("af".repeat(32));
    global.PathUtils = { join: path.join, filename: path.basename };
    global.Zotero = { Profile: { dir: "/test" } };
    global.IOUtils = { getChildren: async () => [], remove: async () => {} };
    const dest = "/test/baidu-attachment-archive/.zotero-baidu-verify-" + "A".repeat(24);
    let reads = 0;
    backend.stat = async name => {
        if (name === dest) return { type: "regular", size: 400 };
        reads++;
        return { type: "regular", size: 150 };
    };
    backend.command = async () => { await wait(650); };
    const events = [];
    await backend.download(remote, dest, v => events.push(v.bytes));
    assert.deepEqual(events, [150, 400]);
    backend.command = async () => { throw new Error("offline"); };
    await assert.rejects(backend.download(remote, dest, () => { throw new Error("display"); }), /offline/);
    const done = reads;
    await wait(550);
    assert.equal(reads, done);
});

test("upload forwards only explicit byte counts on upload-progress lines", async () => {
    const backend = b();
    const pipe = chunks => ({ read: async () => new TextEncoder().encode(chunks.shift() || "") });
    backend.proc = { call: async () => ({
        stdin: { close: async () => {} }, wait: async () => ({ exitCode: 0 }),
        stdout: pipe(["文件名 (12/300 B)\n上传进度 25% (0.2/1 MiB)\n", "上传进度 (120/",
            "400 B)\r", '{"code":0,"data":{"action":"created"}}']),
        stderr: pipe(["上传进度 (400 B/400 bytes)"])
    }) };
    const events = [];
    const result = await backend.run("synthetic-only", [], p => events.push(p));
    assert.ok(result.stdout.includes('"code":0'));
    assert.ok(events.some(p => p.bytes === 120 && p.total === 400));
    assert.ok(events.some(p => p.bytes === 400 && p.total === 400));
    assert.equal(events.length, 2);
});
