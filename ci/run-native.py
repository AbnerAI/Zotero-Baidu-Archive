"""Start the published XPI and a synthetic, offline smoke test in a disposable Zotero profile."""
import json
import os
import subprocess
import sys
import shutil
import tempfile
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
app, cli = [Path(value).resolve(strict=True) for value in sys.argv[1:]]
with tempfile.TemporaryDirectory(prefix="zba-native-") as scratch:
    base = Path(scratch).resolve()
    profile, data, linked, config = [base / name for name in ("profile", "data", "linked", "cli-state")]
    ext = profile / "extensions"
    for folder in (ext, data, linked, config):
        folder.mkdir(parents=True)
    manifest = json.loads((root / "addon/manifest.json").read_bytes())
    xpi = root / "dist" / ("zotero-baidu-archive-" + manifest["version"] + ".xpi")
    plugin_id = manifest["applications"]["zotero"]["id"]
    (ext / (plugin_id + ".xpi")).write_bytes(xpi.read_bytes())
    test_id = "compatibility-smoke@example.invalid"
    driver = {"manifest_version":2,"name":"Archive compatibility fixture","version":"1.0",
              "applications":{"zotero":{"id":test_id,"strict_min_version":"10.0.8","strict_max_version":"10.*","update_url":"https://example.invalid/test"}}}
    with ZipFile(ext / (test_id + ".xpi"), "w", ZIP_DEFLATED) as archive:
        archive.writestr("manifest.json", json.dumps(driver))
        archive.write(root / "ci/driver.js", "bootstrap.js")
        archive.write(root / "ci/platform-smoke.js", "platform-smoke.js")
    prefs = {"extensions.autoDisableScopes":0,"extensions.enabledScopes":15,"extensions.startupScanScopes":15,
             "extensions.zotero.dataDir":str(data),"extensions.zotero.useDataDir":True,"extensions.zotero.baseAttachmentPath":str(linked),
             "extensions.zotero.saveRelativeAttachmentPath":True,"extensions.zotero.sync.autoSync":False,"extensions.zotero.firstRun2":False,
             "extensions.zotero.firstRun.saveIcon":False,"extensions.zotero.automaticScraperUpdates":False,
             "extensions.zotero.integration.skipInstallation":True,"extensions.zotero.httpServer.enabled":False,
             "extensions.baidu-archive.connectionIntroSeen":True,"extensions.baidu-archive.cliPath":str(cli),
             "app.update.enabled":False,"extensions.update.enabled":False,"network.proxy.type":1,"network.proxy.http":"127.0.0.1",
             "network.proxy.http_port":9,"network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":9}
    (profile/"user.js").write_text("".join("user_pref("+json.dumps(k)+", "+json.dumps(v)+");\n" for k,v in prefs.items()))
    (base/"synthetic-smoke.json").write_text(json.dumps({"kind":"zba-native","base":str(linked)}))
    env = dict(os.environ, MOZ_HEADLESS="1", MOZ_CRASHREPORTER_DISABLE="1", XDG_CONFIG_HOME=str(config),
               BDPAN_CONFIG_PATH=str(config/"config.json"), BDPAN_CONFIG_DIR=str(config))
    args = [str(app),"-headless","-no-remote","-profile",str(profile),"-datadir",str(data),"-offline",
                             "-ZoteroSkipBundledFiles","-ZoteroDebugText"]
    if sys.platform == "darwin" and shutil.which("sandbox-exec"):
        args = ["/usr/bin/sandbox-exec","-p",'(version 1)(allow default)(deny network-outbound (remote ip "*:*"))',*args]
    proc = subprocess.Popen(args,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    try:
        log = proc.communicate(timeout=170)[0]
    except subprocess.TimeoutExpired:
        proc.kill()
        log = proc.communicate()[0]
    report = base / "report.json"
    if not report.exists() or not json.loads(report.read_bytes()).get("passed"):
        print(report.read_text() if report.exists() else "No native result")
        print(log[-9500:].decode("utf-8",errors="replace"))
        raise SystemExit(1)
    print(report.read_text())
