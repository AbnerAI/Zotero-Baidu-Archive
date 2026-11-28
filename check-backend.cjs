const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
require("./addon/backend.js");

async function testPartialCleanup() {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), "zotero-bdpan-part-"));
    try {
        const folder = path.join(profile, "baidu-attachment-archive");
        await fs.mkdir(folder);
        global.Zotero = { Profile: { dir: profile } };
        global.PathUtils = { join: path.join, filename: path.basename };
        global.IOUtils = {
            getChildren: async dir => (await fs.readdir(dir)).map(name => path.join(dir, name)),
            remove: (file, options) => fs.rm(file, { force: options.ignoreAbsent })
        };
        const b = Object.create(BaiduArchiveBackend.prototype);
        const remote = b.pathForDigest("ab".repeat(32));
        const name = ".zotero-baidu-verify-" + "a".repeat(24);
        const local = path.join(folder, name);
        b.command = async () => {
            await fs.writeFile(local + ".part", "partial test payload", { flag: "wx" });
            throw new Error("transfer interrupted");
        };
        await assert.rejects(b.download(remote, local), /transfer interrupted/);
        assert.deepEqual(await fs.readdir(folder), []);

        await fs.writeFile(local + ".part", "existing partial");
        await assert.rejects(b.download(remote, local), /已存在/);
        assert.equal(await fs.readFile(local + ".part", "utf8"), "existing partial");
        await fs.unlink(local + ".part");
        await fs.symlink(path.join(profile, "absent"), local + ".part");
        await assert.rejects(b.download(remote, local), /已存在/);
        assert.equal((await fs.lstat(local + ".part")).isSymbolicLink(), true);
        await assert.rejects(b.download(remote, path.join(profile, name)), /专用/);
    }
    finally {
        await fs.rm(profile, { recursive: true, force: true });
    }
}

testPartialCleanup().then(() => console.log("PASS download partial cleanup and ownership guards"))
    .catch(error => { console.error(error); process.exitCode = 1; });
