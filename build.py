"""Build the public Zotero XPI from the add-on source and its license."""

import hashlib
import json
import os
import tempfile
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parent
ADDON = ROOT / "addon"
MODULES = (
    "backend.js",
    "baiduConnection.js",
    "bootstrap.js",
    "collectionBadges.js",
    "connectionView.js",
    "core.js",
    "manifest.json",
    "migration.js",
    "progress.js",
    "statusColumn.js",
)


def build():
    manifest = json.loads((ADDON / "manifest.json").read_text(encoding="utf-8"))
    destination = ROOT / "dist" / f"zotero-baidu-archive-{manifest['version']}.xpi"
    destination.parent.mkdir(exist_ok=True)
    members = {"LICENSE": (ROOT / "LICENSE").read_bytes()}
    members.update((name, (ADDON / name).read_bytes()) for name in MODULES)

    # Fixed metadata and stored entries produce the same bytes on every platform.
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as output:
        temporary = Path(output.name)
    try:
        with ZipFile(temporary, "w", compression=ZIP_STORED) as package:
            for name, data in sorted(members.items()):
                entry = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                package.writestr(entry, data)
        with ZipFile(temporary) as package:
            if package.testzip() or set(package.namelist()) != set(members):
                raise ValueError("XPI verification failed")
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)
    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    print(f"{digest}  {destination.relative_to(ROOT)}")


if __name__ == "__main__":
    build()
