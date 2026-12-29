# OpenList 音乐源(Songloft 插件)

通过 OpenList / AList REST API 接入外部网盘音乐库的 [Songloft](https://github.com/songloft-org/songloft) 音源插件。

## 功能

- **服务器管理**:添加 / 更新 / 删除多个 OpenList(AList v3 兼容)服务器,支持账号登录与游客模式,可一键测试连接
- **目录浏览**:逐层浏览网盘目录,自动过滤只显示音频文件(mp3 / flac / wav / ape / ogg / opus / m4a 等)
- **页面试听**:点击音频文件直接播放(内置迷你播放器,队列=当前目录全部音频,支持上下首/进度/连续坏源跳过),无需先入库
- **入库与歌单**:多选音频文件后直接入库,或导入到新建 / 已有歌单
- **整文件夹入库 / 建歌单**:多选模式下可直接勾选文件夹(无需进入文件夹逐首选择),后端递归扫描全部子目录里的音频文件后批量入库或写入歌单,大文件夹带进度、可取消、可后台运行
- **复制文件夹到本地音乐目录**:把所选文件夹(或散选文件)递归下载到 Songloft 本地音乐目录的指定子文件夹下,保留网盘的子文件夹层级;下载完成后歌曲自动转为本地歌曲,已是本地的歌曲自动跳过。默认跳过名为 `attachments` 的目录(任意层级,不区分大小写,网盘常见且塞满空文件)和 0 字节的空音频文件;扫描与下载均并发执行(默认 4 路并发),大文件夹明显更快
- **播放解析**:播放时实时解析直链——`raw_url` 指向 OpenList 自身(代理/本地)时直接使用;指向第三方网盘 CDN 的快照直链因可能过期,改走 `/d/<path>?sign=` 每次重新解析新直链
- **全局搜索**:聚合所有已配置服务器的 `fs/search`,接入 Songloft 搜索
- **封面与歌词**:代理 OpenList 的 thumb 封面,经 `fs/get` 的 `related` 字段查找同级同名 `.lrc` 歌词

## 使用说明

### 整文件夹入库 / 建歌单

1. 在「文件浏览」页点右上角 **多选**,此时文件夹和音频文件都会出现复选框。
2. 勾选一个或多个文件夹(也可以混选音频文件),顶部多选操作栏会显示「已选 N 项(含 M 个文件夹)」。
3. 点 **直接入库** 把文件夹内全部音频(递归子目录)导入曲库;点 **建歌单** 可同时导入并写入新建或已有歌单。
4. 任务在插件后端逐步执行,对话框展示扫描目录数、发现音频数、入库进度和失败明细;点 **后台运行** 可收起为横幅,任务不中断;点 **取消任务** 会在当前步骤结束后停止。
5. 单个目录读取失败不会中断整体任务,会在结果里提示失败目录数。

### 复制到本地音乐文件夹

1. 多选勾选要复制的文件夹(或音频文件),点 **复制到本地**。
2. 在弹窗里确认/修改「本地目标文件夹名」(默认取所选文件夹名或当前目录名),点 **开始复制**。
3. 插件先登记远程歌曲,再逐个通过宿主下载到本地音乐目录(`music_path`)下的目标文件夹中,并保留子文件夹结构:
   - 只选一个文件夹:目标文件夹下直接是其内容(如 `周杰伦/专辑A/晴天.mp3`)
   - 多选:目标文件夹下每个文件夹各占一层,散选文件放在目标文件夹根下
4. 已下载过的歌曲会按 `dedup_key` 识别并跳过;下载失败的歌曲保留为远程歌曲记录,不影响曲库中继续在线播放。
5. **默认跳过规则**:递归扫描时会自动跳过名为 `attachments` 的目录(任意层级,不区分大小写——部分网盘会在每个目录下生成该文件夹并塞满空文件),以及 0 字节的空音频文件;跳过的目录数会显示在任务结果里。
6. **并发加速**:目录扫描与文件下载默认各 4 路并发(扫描按目录并发、下载按文件并发),大文件夹的扫描和复制耗时显著缩短;单个目录读取失败或单个文件下载失败不会影响其他任务项。

> 说明:复制到本地依赖宿主的 `songloft.songs.download` 能力,需要较新的 Songloft 宿主版本;若宿主不支持会给出明确提示。使用前请确保已在 Songloft 中配置本地音乐目录(`music_path`)。任务期间请保持插件页面打开(前端每秒轮询进度并保活插件);若插件被重启/驱逐,任务会标记为「已中断」,重新发起即可(已入库/已下载的歌曲会按去重跳过)。

## 开发

```bash
npm install
npm run dev         # watch + auto-upload to local Songloft
npm run build       # produce dist/openlist.jsplugin.zip
npm run validate    # verify plugin.json hashes
```

要求宿主版本 ≥ 2.9.5。

## 结构

```
src/                     # 后端(QuickJS 沙箱)
├── main.ts              # 插件入口
├── router.ts            # 路由注册表
├── routes/              # configs / browser / search / playback / proxy / jobs
└── services/            # openlist-client(REST + token 缓存)/ stream(直链)/ folder-scan(递归扫描)/ jobs(后台任务)
static/                  # 前端
├── index.html           # UI 入口
├── css/style.css        # 仅消费主程序注入的 --md-* CSS 变量
└── js/                  # app.js 入口 + modules/ 模块化源码(esbuild 合并)
```

## 作者

deerwan

## 许可与声明

- 本插件代码以 **Apache-2.0** 许可发布 © 2026 deerwan。
- 本插件是**独立的第三方社区插件**,与 OpenList 官方团队无关联,不代表 OpenList 官方。插件仅通过 OpenList 公开 API 与用户自行部署的 OpenList / AList 服务通信。
- 插件图标使用 OpenList 官方 Logo,素材来源于 [OpenListTeam/Logo](https://github.com/OpenListTeam/Logo) 仓库,按其仓库协议使用;如有不妥请联系删除。
- 本插件的开发参考了官方 [songloft-plugin-dav](https://github.com/songloft-org/songloft-plugin-dav)(WebDAV 音乐源)插件的架构与主程序对接方式,在此致谢。
- 请勿以 "OpenList" 官方名义分发或商业使用本插件;[OpenList](https://github.com/OpenListTeam/OpenList) 服务端本身以 AGPL-3.0 许可发布。
