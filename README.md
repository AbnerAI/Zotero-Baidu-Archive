# Zotero Baidu Archive

[简体中文](README.zh-CN.md)

Keep new papers on your Mac for offline reading and back up their linked PDFs to Baidu Netdisk. When you need disk space, archive a Zotero collection. The plugin verifies the cloud copy before removing the local file. Double-click the original paper to download it again and read it with your Zotero highlights and comments.

```mermaid
flowchart TD
    item["Original Zotero item and attachment"] -.-> notes["Notes and reader annotations<br/>stay in Zotero"]
    item --> local["Linked PDF on this computer"]
    local -->|"Automatic backup"| backup["Upload to Baidu Netdisk<br/>Read back and verify SHA-256"]
    backup -->|"Archive a collection"| safe{"Backup verified for this version<br/>and no other active collection needs it?"}
    safe -->|"No"| keep["Keep the local PDF"]
    safe -->|"Yes"| cloud["Free local space<br/>Keep the verified PDF on Baidu"]
    cloud -->|"Double-click the original item"| restore["Download and verify SHA-256<br/>Reopen the original attachment"]
    classDef zotero fill:#eef3ff,stroke:#506b9e,color:#172942;
    classDef baidu fill:#e7f5ef,stroke:#39745d,color:#143a2e;
    classDef choice fill:#fff5de,stroke:#986d28,color:#4a3410;
    class item,notes,local,keep,restore zotero;
    class backup,cloud baidu;
    class safe choice;
```

## Install and connect

Version **0.1.6** was tested on an Intel Mac with Zotero **10.0.9** and Baidu’s **bdpan 3.9.0** command-line tool for Intel macOS (`darwin-amd64`). The plugin targets Intel macOS builds of Zotero 10.0.9 through 10.x. The Chinese labels below are the ones shown by the plugin.

1. Download `zotero-baidu-archive-0.1.6.xpi` from this repository’s **Releases**. In Zotero, open **Tools → Plugins**, open the gear menu, and choose **Install Plugin From File…**. Use the same steps for later releases.
2. In **Settings → Advanced → Files and Folders**, set the **Linked Attachment Base Directory**. The plugin manages linked PDFs under this folder in **My Library**. If you use Attanger to organize attachments, put its destination inside this directory.
3. Open **Tools → 连接百度网盘** (Connect to Baidu Netdisk). If the tool is missing, choose **打开百度官方安装说明** for Baidu’s installation instructions. After installing it, choose **重新检查** (Check again). If it is already installed in another location, choose **选择已安装的 bdpan** and select the executable. [Baidu’s official installation instructions](https://github.com/baidu-netdisk/bdpan-storage/blob/68cf5c7ba3246036ca350af96d4123de459c22b3/skills/baidu-drive/SKILL.md#安装)
4. Choose **打开百度官方授权页** to sign in on Baidu’s site. After Baidu confirms authorization, return to Zotero and choose **我已完成授权，检查连接**. When upgrading from 0.1.5, the plugin can reuse a verified local tool and an existing Baidu authorization.

Baidu supplies `bdpan` separately. Before using a private copy in your Zotero profile, the plugin checks the executable against the SHA-256 of the supported Intel build, `470092e8eeae2cf232348c28b2e4da043510d7134fa41b6fdf521ab6d0917a8f`. The connection window will tell you if the selected file has a different version or architecture.

## Archive and restore papers

| To do this | In Zotero |
| --- | --- |
| Back up a new paper and keep it locally | Add its linked PDF as usual. Newly added attachments and attachments modified through Zotero enter the backup queue. On the first backup, the plugin downloads the uploaded file and verifies its contents. |
| Free space for an old collection | Right-click the collection and choose **归档到百度网盘并释放本地空间**. This includes its subcollections. PDFs shared with other active collections stay on your Mac. Files already stored only in the archive are skipped. |
| Archive several collections | Submit each collection from its context menu. The plugin processes them in order and checks current membership and shared files when each job starts. The progress panel shows the active transfer. Successful results close after 10 seconds. Errors stay visible. Quitting Zotero clears jobs that are still waiting. |
| Read a paper again | Double-click the original paper or PDF attachment. The plugin downloads and verifies the file before Zotero opens it. |
| Free space again after reading | Right-click the collection and choose **再次归档已取回的附件**. This archives the PDFs you brought back and leaves newly added local papers in place. |

After restoring a PDF, you can use Attanger to rename or move the local attachment. The plugin checks the Zotero attachment key and the file contents. If that link points to a different PDF, it reports a conflict and preserves both the archived copy and the file occupying the path.

## See where a PDF is stored

Enable **存放位置** (Storage location) in the item list. The cloud symbol refers to a copy verified by this plugin. Baidu’s desktop client shows the status of its own sync folders.

| Indicator | Meaning |
| --- | --- |
| 💻 | This PDF is local. The plugin has yet to confirm an archive copy of the current version. |
| 💻☁️ | The local PDF matches its verified Baidu archive copy. |
| ☁️ | The PDF is stored only in the Baidu archive. Open the attachment to restore it. |

Collection badges show how much PDF content is currently cloud-only across the collection and its subcollections. Identical PDFs count once. The total changes when you restore a file.

## Notes, annotations, and moving to another Mac

Baidu stores the archived PDFs under `/apps/bdpan/ZoteroArchive/v1/`, with each file named by its SHA-256. Two different papers can have the same attachment title and still be restored independently. Archiving keeps the original Zotero attachment key, so the reader’s highlights and annotations remain associated with that attachment. Zotero manages note text, annotations, and images embedded in notes separately from the PDF archive.

When backing up or migrating a library, keep all three of these locations together. [Zotero’s guide to data directories and backups](https://www.zotero.org/support/zotero_data)

- **The `baidu-attachment-archive/` folder in the Zotero profile.** Its `manifest.json` maps attachment keys to archived PDFs.
- **The Zotero data directory.** It holds the library database, notes, annotations, and locally stored files such as embedded note images.
- **The linked attachment base directory.** It holds the linked PDFs that still live on your Mac.

## Test and build

From the repository root, run the tests with Node.js 22 and build the XPI with Python 3.9 or later. Both commands run offline using the standard libraries and work without a Baidu account or an installed copy of `bdpan`.

```sh
node --test check-*.cjs
python3 build.py
```

The build writes `dist/zotero-baidu-archive-0.1.6.xpi` and prints its SHA-256. Rebuilding the same source produces an identical XPI.

## License

The plugin, tests, and build script use the MIT License. Baidu supplies its command-line tool under its own terms. [MIT License](LICENSE)
