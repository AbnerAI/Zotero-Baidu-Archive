# Zotero 百度网盘附件归档

[English](README.md)

在 Zotero 里右键归档一个分类，可以把暂时不用的外链 PDF 留在百度网盘。插件先核验云端副本，再释放本地空间。以后双击原文献或原附件，就能取回 PDF，接着查看原有高亮和批注。

```mermaid
flowchart TD
    item["Zotero 原文献条目和附件"] -.-> notes["笔记和阅读器批注<br/>保存在 Zotero 文献库"]
    item --> local["本机保存外链 PDF"]
    local -->|"自动备份"| backup["上传至百度网盘<br/>回读文件并校验 SHA-256"]
    backup -->|"右键归档分类"| safe{"备份与本机文件一致，且<br/>其他在用分类无需保留？"}
    safe -->|"否"| keep["保留本机 PDF"]
    safe -->|"是"| cloud["释放本机空间<br/>百度网盘保留已校验的 PDF"]
    cloud -->|"双击原文献条目"| restore["下载并校验 SHA-256<br/>打开原附件"]
    classDef zotero fill:#eef3ff,stroke:#506b9e,color:#172942;
    classDef baidu fill:#e7f5ef,stroke:#39745d,color:#143a2e;
    classDef choice fill:#fff5de,stroke:#986d28,color:#4a3410;
    class item,notes,local,keep,restore zotero;
    class backup,cloud baidu;
    class safe choice;
```

*新附件自动备份后仍可离线阅读。何时释放本地副本，由你在分类菜单里决定。*

## 安装与连接

**0.1.6 已在 Intel Mac、Zotero 10.0.9 和百度个人命令行工具 bdpan 3.9.0 上验证。** 本版适用于 Intel 版 macOS Zotero，插件清单允许安装在 Zotero 10.0.9 至 10.x。

1. 在本仓库的 **Releases** 下载 `zotero-baidu-archive-0.1.6.xpi`。打开 Zotero 的「工具 → 插件」，在齿轮菜单里选择「从文件安装插件」，选中下载的 XPI。
2. 在「设置 → 高级 → 文件和文件夹」中设置**链接附件的基目录**。插件处理个人文献库中位于此目录内的外链 PDF。如果你用 Attanger 管理附件，确认它的目标文件夹位于该基目录内。
3. 打开「工具 → 连接百度网盘」。首次使用可点「打开百度官方安装说明」单独安装 bdpan，完成后点「重新检查」。如果已经安装，也可以点「选择已安装的 bdpan」指定程序。[百度官方安装脚本](https://raw.githubusercontent.com/baidu-netdisk/bdpan-storage/68cf5c7ba3246036ca350af96d4123de459c22b3/skills/baidu-drive/scripts/install.sh)
4. 在向导中打开百度官方授权页。授权完成后，回到 Zotero 点「我已完成授权，检查连接」。从 0.1.5 升级时，插件可以复用通过校验的本机工具及仍然有效的授权。

插件会核对 Intel 版 bdpan 3.9.0（`darwin-amd64`）的 SHA-256，然后使用本机私有副本。支持的校验值为 `470092e8eeae2cf232348c28b2e4da043510d7134fa41b6fdf521ab6d0917a8f`。其他版本或架构会在向导中提示。

## 归档、取回与再次归档

| 想做什么 | 在 Zotero 中怎么做 |
| --- | --- |
| 备份新论文，留在本机阅读 | 照常添加外链 PDF。新增或经 Zotero 修改的附件会进入自动备份队列。首次备份会从百度回读文件并校验内容。 |
| 为旧分类释放空间 | 右键分类，选择「归档到百度网盘并释放本地空间」。范围包括子分类。仍被其他在用分类共用的 PDF 会保留在本机，已经仅存云端的附件会跳过。 |
| 连续归档几个分类 | 逐个右键提交。插件按顺序处理，轮到时重新核对分类成员和共享关系。成功提示 10 秒后关闭，有失败项时会保留错误信息。退出 Zotero 会清空等待队列。 |
| 重读云端论文 | 双击原文献或原附件。插件取回 PDF、校验内容，再交给 Zotero 阅读器打开。 |
| 读完后再次释放空间 | 右键分类，选「再次归档已取回的附件」。这样可以保留该分类后来新增的本地 PDF。 |

取回后可以继续用 Attanger 重命名或移动本地附件。插件根据 Zotero 附件标识和 PDF 内容校验归档对应关系。如果附件链接被另一份不同内容的 PDF 占用，插件会提示冲突，并保留原归档和占用该位置的文件。

## 怎么看存放位置

在文献列表中启用「存放位置」列。☁️ 表示本插件已经校验的百度归档副本。百度网盘桌面客户端的同步进度可在客户端查看。

| 标记 | 当前状态 |
| --- | --- |
| 💻 | PDF 在本机，插件尚未确认当前版本有归档副本 |
| 💻☁️ | 本机 PDF 与已校验的归档副本一致 |
| ☁️ | PDF 仅在云端，双击后取回 |

左侧分类标签会显示「已归档 20 MB」或「部分归档 2 GB」等状态。容量包含该分类及子分类中当前仅存云端的 PDF，相同内容只计一次。取回文件后，这个数字会随之更新。

## 笔记与迁移

百度网盘中的独立归档目录是 `/apps/bdpan/ZoteroArchive/v1/`。每个 PDF 按内容的 SHA-256 保存，即使两份不同的附件显示同一个标题，也能区分。归档保留 Zotero 原附件标识，文字笔记、阅读器高亮、批注及笔记内嵌图片仍由 Zotero 管理。[Zotero 数据目录与备份](https://www.zotero.org/support/zotero_data)

迁移电脑或从备份恢复时，需要一起保留下列三个目录。

- **Zotero 配置目录下的 `baidu-attachment-archive/`**，其中的 `manifest.json` 记录每个附件对应哪个云端 PDF。
- **Zotero 数据目录**，保存文献库数据库、笔记、批注及本地存储的内嵌图片等文件。
- **链接附件的基目录**，保存仍留在本机的外链 PDF。

## 测试与构建

在仓库根目录执行以下命令。测试使用 Node.js 22 的内置测试工具，构建使用 Python 3.9 或更高版本的标准库。两步都可离线执行，无需百度账户或已安装的 bdpan。

```sh
node --test check-*.cjs
python3 build.py
```

安装包生成在 `dist/zotero-baidu-archive-0.1.6.xpi`。构建脚本会输出 SHA-256，相同源码生成字节一致的 XPI。

## 许可

插件源码、测试和构建脚本采用 MIT 许可证。bdpan 由百度单独提供，适用该工具的相关条款。[MIT 许可证](LICENSE)
