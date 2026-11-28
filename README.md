# Zotero Baidu Archive

[简体中文](README.zh-CN.md)

Keep new papers on your computer for offline reading and back up their linked PDFs to Baidu Netdisk. When you need disk space, archive a Zotero collection. The plugin verifies the cloud copy before removing the local file. Double-click the original paper to download it again and read it with your Zotero highlights and comments.

```mermaid
flowchart TD
    local["Linked PDF on this computer"] -->|"Automatic backup and read-back verification"| baidu["Verified PDF in Baidu Netdisk"]
    baidu -->|"Archive a collection, keeping shared PDFs local"| cloud["Cloud-only attachment"]
    cloud -->|"Open the original Zotero attachment"| reader["Download, verify and read with original annotations"]
    local -->|"Copy the whole linked attachment folder"| folder["Local PDFs and portable index on the new computer"]
    library["Original Zotero library<br/>items, notes, annotations and embedded images"] --> next["Restore archive links in Zotero"]
    folder --> next
    next -->|"Open a cloud-only paper"| reader
```

## Install and connect

Version **0.2.2** supports Zotero **10.0.8 through 10.x** on Intel Macs, Apple Silicon Macs, and Windows x64. On Windows, use a **fixed local NTFS drive** for linked attachments. Network shares, junctions and symbolic links are outside the supported Windows storage configuration.

1. Download `zotero-baidu-archive-0.2.2.xpi`. In Zotero, open **Tools → Plugins**, open the gear menu, and choose **Install Plugin From File…**. [Download the latest release](https://github.com/AbnerAI/Zotero-Baidu-Archive/releases/latest)
2. In **Settings → Advanced → Files and Folders**, set the **Linked Attachment Base Directory**. The plugin manages linked PDFs under that directory in **My Library**. Zotero can create linked attachments without ZotFile. If you organize attachments with Attanger, set its destination inside this directory.
3. Open **Tools → 连接百度网盘** (Connect to Baidu Netdisk). On macOS, follow the official installation instructions for your Zotero architecture, then choose **重新检查** or **选择已安装的 bdpan**. On Windows, choose **从百度下载 Windows 工具**, unzip the download, and use **选择 bdpan.exe**. [Baidu’s official setup instructions](https://github.com/baidu-netdisk/bdpan-storage/blob/68cf5c7ba3246036ca350af96d4123de459c22b3/skills/baidu-drive/SKILL.md#安装)
4. Choose **打开百度官方授权页**, authorize on Baidu’s site, then return to Zotero and choose **我已完成授权，检查连接**.

Baidu supplies the **bdpan 3.9.0** executable separately. The XPI contains the plugin code and its license. Before running bdpan, the plugin verifies the extracted executable against the SHA-256 for the current Zotero architecture.

| Platform | SHA-256 of the executable |
| --- | --- |
| macOS Intel (`darwin-amd64`) | `470092e8eeae2cf232348c28b2e4da043510d7134fa41b6fdf521ab6d0917a8f` |
| macOS Apple Silicon (`darwin-arm64`) | `fb590b99c5eee7223cc035883ebb9e8d1dab77fc827cdd5e7d25f67efaffc1dc` |
| Windows x64 (`windows-amd64`) | `508d05417f29cea545846ac02ef32cbed288d5304a394c43c15b2150265235ae` |

## Archive and restore papers

| To do this | In Zotero |
| --- | --- |
| Back up a new paper and keep it locally | Add its linked PDF as usual. Newly added attachments and attachments modified through Zotero enter the backup queue. On the first backup, the plugin downloads the uploaded file and verifies its contents. |
| Free space for an old collection | Right-click the collection and choose **归档到百度网盘并释放本地空间**. This includes its subcollections. PDFs shared with other active collections stay on your computer. Files already stored only in the archive are skipped. |
| Archive several collections | Submit each collection from its context menu. The plugin processes them in order and checks current membership and shared files when each job starts. The progress panel shows the active transfer. The result card closes after 10 seconds, including when some files fail. Right-click the collection and choose **查看分类归档明细** to see its latest result and errors. Quitting Zotero clears jobs that are still waiting. |
| Retry a partial archive | Right-click the collection and choose **只重试失败的附件**. The count is the number of attachments eligible for this retry. The plugin remembers failures across restarts and rechecks membership when the job starts. Older reports that contain only a count cannot identify individual attachments. |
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

## Move to another computer

You need the **original Zotero library**, the **entire linked attachment base directory**, and access to the **same Baidu account**. If your base directory is named `ZoteroLinkDest`, copy that entire folder. Its location or drive letter can change.

1. **On the old computer**, wait for backup and archive operations to finish. Choose **Tools → 准备换机：更新附件目录中的迁移清单…** to write a fresh `ZoteroArchive-Migration-<device>.json` inside the base directory. Copy the whole directory, including its index, subfolders and local PDFs. Cloud-only PDFs stay on Baidu. The index records attachment identities and file checksums.
2. **Restore the original Zotero library on the new computer.** You can sync the same library through your Zotero account. If you use this route, check that the embedded images in your notes have also synced to the new computer. For a complete offline transfer, close Zotero before copying the **Zotero data directory**. Keep `zotero.sqlite` and `storage/` together. The database contains the notes, highlights and attachment relationships. Images embedded in notes have their own files in `storage/`. Back up any existing destination library separately before restoring, and keep the live database outside Baidu, OneDrive or other desktop sync folders. [Zotero data directories and backups](https://www.zotero.org/support/zotero_data)
3. **On the new computer**, set the Linked Attachment Base Directory to the copy, install the plugin and connect to the same Baidu account. Choose **Tools → 从已复制的附件目录接续归档…**. If more than one old computer generated an index, select the one you copied from. The completion panel reports local, cloud-only, missing, conflicting and unmatched attachments.
4. Check one paper of each kind. A local PDF should open immediately. A cloud-only PDF downloads on demand and opens under its original attachment. If the panel reports an issue, check the library, copy and base-directory selection before retrying.

The index travels inside the folder you already copy. Migration reconnects the existing attachment records. Your notes, annotations and embedded images retain their original Zotero records, with one copy of each note. The PDF archive uses content hashes under `/apps/bdpan/ZoteroArchive/v1/` so files with identical titles and different content remain distinct.

## Test and build

From the repository root, run the tests with Node.js 22 and build the XPI with Python 3.9 or later. Both commands run offline using the standard libraries and work without a Baidu account or an installed copy of `bdpan`.

```sh
node --test check-*.cjs
python3 build.py
```

The build writes `dist/zotero-baidu-archive-0.2.2.xpi` and prints its SHA-256. Rebuilding the same source produces an identical XPI.

An end-to-end test on Intel macOS with Zotero 10.0.9 moved a mixed collection between two clean profiles and checked the original note text, highlight positions and embedded image bytes. The repository also includes native compatibility jobs for Windows x64 and Apple Silicon. Their results are recorded per commit. [Compatibility workflow](.github/workflows/compatibility.yml)

## License

The plugin, tests, and build script use the MIT License. Baidu supplies its command-line tool under its own terms. [MIT License](LICENSE)
