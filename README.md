# OpenList 音乐源(Songloft 插件)

通过 OpenList / AList REST API 接入外部网盘音乐库的 [Songloft](https://github.com/songloft-org/songloft) 音源插件。

> 支持 **远程在线播放 OpenList 文件**、**定期拉取 OpenList 目录生成/更新歌单**(参考 [BBC-LEARNING](https://github.com/jerryrat/BBC-LEARNING) 的定时歌单模式),以及 **把歌曲复制到本地音乐文件夹**(保留目录结构、并发下载、写入标签/封面/歌词)。

## 功能

- **服务器管理**:添加 / 修改 / 删除多个 OpenList(AList v3 兼容)服务器,支持账号登录与游客模式,可一键测试连接;已配置服务器列表带 **编辑** 按钮,可单独修改地址、用户名或密码(密码留空表示不修改,配置名称因被已入库歌曲引用不可改名)
- **目录浏览**:逐层浏览网盘目录,自动过滤只显示音频文件(mp3 / flac / wav / ape / ogg / opus / m4a 等)
- **页面试听**:点击音频文件直接播放(内置迷你播放器,队列=当前目录全部音频,支持上下首/进度/连续坏源跳过),无需先入库
- **整文件夹入库 / 自动建歌单**:多选模式下可直接勾选文件夹(无需进入文件夹逐首选择),后端 4 路并发递归扫描全部子目录里的音频文件后批量入库,并**自动创建/更新对应文件夹歌单**(与定期拉取歌单共用 `openlist-playlist:<服务器>:<路径>` 标记,重复拉取幂等更新、原子替换成员,无需手动建歌单);也可在发起时指定已有歌单
- **定期拉取歌单(推荐)**:按间隔自动扫描指定 OpenList 目录,登记远程歌曲并原子替换对应歌单成员;远端增删歌曲后歌单自动同步,无需手动维护
- **在线直接播放(不复制文件)**:入库后的歌曲保持为远程歌曲,Songloft 播放时调用本插件实时解析 OpenList 直链并直接向 OpenList 拉流,不下载/复制文件;可在设置里选择「直连 OpenList 直链」或「经插件对外流 `/stream`」(URL 永不过期,每次播放实时解析新直链)
- **标题与标签**:入库时以 `Range` 读取音频头部,优先采用内嵌 `TITLE / ARTIST / ALBUM`(MP3 ID3v2 `TIT2/TPE1/TALB`、FLAC VORBIS `TITLE/ARTIST/ALBUM`、MP4/M4A `©nam/©ART/©alb`);标签缺失时再按文件名解析(默认「歌名 - 歌手」,并结合所在目录名兼容「歌手 - 歌名」,同时还原 `+` 为空格),避免把歌手名当成歌名
- **歌词显示**:优先读取音频同级同名 `.lrc`,没有同名 `.lrc` 时以 `Range` 读取音频头部并解析内嵌歌词(ID3 USLT / FLAC VORBIS LYRICS / MP4 ©lyr),远程歌曲在播放界面也能显示歌词
- **播放解析**:播放时实时解析直链——`raw_url` 指向 OpenList 自身(代理/本地)时直接使用;指向第三方网盘 CDN 的快照直链因可能过期,改走 `/d/<path>?sign=` 每次重新解析新直链
- **全局搜索**:聚合所有已配置服务器的 `fs/search`,接入 Songloft 搜索
- **封面与歌词代理**:优先代理 OpenList 的 thumb;无 thumb 时先读 64KB 头部解析 FLAC PICTURE / ID3 APIC / MP4 `covr` 偏移与长度,再用**一次精准 Range 只取图片字节**(最多 10MB),不拉取整段音频前缀。直链/文件元信息与封面偏移均带内存缓存(列表并发渲染每首冷请求只需 1 次 `fs/get`,热请求零上游调用);对超过 120KB 的内嵌 PNG 封面(如 3000×3000 / 8MB 的超大图),普通请求快速返回 `404 + X-Cover-Needs-Compress: 1` 不再下载原图,由插件页后台任务用 `?original=1` 取原图、浏览器原生 canvas 缩放到 400px 转小体积 JPEG 后回传 `/api/cover-cache`,写入内存 LRU 与持久化存储(实测 8.38MB PNG → 37KB JPEG),之后所有请求直接命中压缩图;普通小图与 thumb 走插件 LRU 缓存 + 7 天浏览器缓存。歌词按同名 `.lrc` → 内嵌歌词顺序回退
- **二进制传输优化**:宿主 QuickJS 的 `Response.arrayBuffer()` 逐字节 `substr+parseInt`,8MB 封面需 800 万次字符串切片并阻塞整个事件循环。本插件挂接宿主异步 fetch 帧直接取 `bodyHex`,用原生 `__go_buffer_to_string(hex,'base64')` 转换并以 `{base64:true}` 写流式响应,热封面命中约 0.12s,冷并发 20 张封面由 19.9s 降至约 5s
- **切歌/下一首加速**:
  - 直链缓存 TTL 2 小时、上限 600 条;解析某首歌后后台用一次 `fs/list` 拿到同目录全部文件 sign,结合 `/p/` 代理前缀**批量预热同目录兄弟歌曲直链**,同一文件夹/专辑切下一首时 `/api/music/url` 零 `fs/get` 命中(约 0.05s)
  - 歌词结果缓存 30 分钟;封面偏移缓存 1 小时,小封面落在 64KB 头部内时直接切片,只发一次 Range
  - **未压缩的超大 PNG 封面不再在普通请求里下载原图**(8MB 原图会与音频抢 OpenList/SMB 带宽,导致点下一首卡顿):普通请求 0.3s 内返回 `404 + X-Cover-Needs-Compress: 1`,仅插件页后台压缩任务用 `?original=1` 取原图,canvas 缩放为 400px JPEG 后回传 `/api/cover-cache`,写入内存 LRU **并持久化到 `songloft.storage`**(插件重启后仍命中);待压缩清单持久化,插件页打开后空闲自动逐张处理
  - 前端迷你播放器缓存 `/api/preload` 返回的直链,切下一首直接复用不再等待 `/api/play-url`;切歌时 abort 正在进行的封面压缩下载
  - 构建层:使用 plugin-toolchain 生产模式(esbuild minify + `main.jsc` QuickJS 字节码 + 静态资源 hash),运行时减少桥接调用与 JSON 往返
- **内存预加载(切歌加速)**:「服务器管理」页可设置预加载歌曲数(默认 5,0~20 可自定义;0 = 关闭)。播放或切歌时只预热接下来 N 首的 OpenList 播放直链到插件内存,页面仅对紧接着 1 首用 `<audio preload="metadata">` 预取音频头部;不提前拉取封面。超大 PNG 封面只在当前歌曲稳定起播 1.5s 后按需用浏览器 canvas 压缩并回传持久化缓存,切歌立即取消

> **默认跳过规则**:递归扫描时默认跳过名为 `attachments` 的目录(任意层级、不区分大小写——部分网盘在每个目录下生成该文件夹并塞满空文件),以及 0 字节的空音频文件;跳过的目录与空文件数会显示在任务结果和定时任务结果里。

## 使用说明

### 整文件夹入库 / 建歌单

1. 在「文件浏览」页点右上角 **多选**,此时文件夹和音频文件都会出现复选框。
2. 勾选一个或多个文件夹(也可以混选音频文件),顶部多选操作栏会显示「已选 N 项(含 M 个文件夹)」。
3. 点 **直接入库** 把文件夹内全部音频(递归子目录)导入曲库,并自动创建/更新同名文件夹歌单(再次拉取同一目录会复用并原子更新歌单成员);点 **建歌单** 可同时导入并写入新建或已有歌单。
4. 任务在插件后端逐步执行,对话框展示扫描目录数、发现音频数、入库进度和失败明细;点 **后台运行** 可收起为横幅,任务不中断;点 **取消任务** 会在当前步骤结束后停止。
5. 单个目录读取失败不会中断整体任务,会在结果里提示失败目录数。

### 定期拉取 OpenList 目录为歌单

参考 [BBC-LEARNING](https://github.com/jerryrat/BBC-LEARNING) 的定时歌单模式:

1. 打开「定时任务」页,选择服务器、填写要拉取的远端文件夹路径(如 `/音乐/周杰伦`),任务类型选 **定期拉取歌单**(默认)。
2. 填写 **歌单名称** 与可选的 **最多歌曲数**(0 = 全部),设置执行间隔(分钟/小时),点 **保存定时任务**。
3. 插件通过 description 里的 `openlist-playlist:<服务器>:<路径>` 标记识别对应歌单,因此歌单改名不会丢关联:
   - 首次同步创建歌单并写入全部远程歌曲;
   - 之后每次同步先扫完整个目录、批量登记歌曲,再一次性 `replaceSongs` 原子替换歌单成员(失败时保留原歌单不变);
   - 歌曲依然写入 `lyricRemoteUrl`(同名 `.lrc` / 内嵌歌词),播放时直连 OpenList。
4. 列表里可随时 **启用/停用**、**立即执行**、**编辑** 或 **删除**;每项显示上次运行结果(同步数量、新增/移除、跳过、失败原因)和下次执行时间。
5. **常驻运行**:插件启动时会尝试自动把自己加入宿主「常驻运行」列表,避免空闲卸载导致定时器停摆;若宿主版本不支持,请在插件菜单里手动开启 **常驻运行**。同一时刻只允许一个活动任务(手动任务与定时任务共用队列)。

> 定时任务也支持「仅入库」动作(只登记远程歌曲,在线播放)与「入库并复制到本地」动作(复制到本地音乐目录下指定文件夹,可在表单里填写目标文件夹名)。

### 在线直接播放(不复制文件)

- 通过「直接入库」或定时任务添加的歌曲是 **远程歌曲**,不会下载到本地。在 Songloft 里播放时,宿主会调用本插件的 `/api/music/url` 接口实时解析 OpenList 直链,然后由播放端直接向 OpenList 拉流——每次播放都直接使用 OpenList 挂载的文件。
- 「服务器管理」页的 **在线播放方式** 可选:
  - **直连 OpenList 直链**(默认):返回实时解析出的 OpenList 直链(带 `sign` 签名)。
  - **经插件对外流 `/stream/:token`**:返回插件自身的对外流地址(URL 永不过期),每次播放时 302 到实时解析的新直链,适合直链会过期或需要固定播放地址的场景;需要能推导出对外地址(Docker 部署请在「对外地址」里填写)。
- 同名 `.lrc` 优先;没有 `.lrc` 时插件会请求音频头部的 `Range: bytes=0-262143`,解析 MP3 ID3 USLT、FLAC VORBIS `LYRICS` / `UNSYNCEDLYRICS`、MP4/M4A `©lyr` 内嵌歌词。
- **断点续传与弱网播放**:插件不做字节中转,只解析出可播放的 OpenList 真实地址,播放端与 OpenList 之间直接支持 HTTP `Range` 请求(拖动进度/续播返回 `206 Partial Content`);OpenList API 调用设置 10s 超时,仅对网络异常/5xx 退避重试一次,确定性的 `object not found` 不重试以免内网加载卡顿,凭证过期自动重登一次;部分 SMB 存储对路径含空格的文件在 `fs/get` 报 `object not found`,插件会自动用 `fs/list` 签名与 `/p/` 代理前缀拼出可播放直链。

### 复制歌曲到本地音乐文件夹

1. 在「文件浏览」页点右上角 **多选**,勾选音频文件或整个文件夹(可多选)。
2. 点底部 **复制到本地**,填写目标文件夹名(默认取所选文件夹名,位于 Songloft 设置的本地音乐目录下),确认开始。
3. 任务会递归扫描(默认跳过 `attachments` 目录与 0 字节空文件),先批量登记远程歌曲,再 4 路并发下载到本地;保留网盘子目录结构,已是本地歌曲自动跳过。
4. 下载时宿主会把标题/歌手/专辑、封面与歌词写入本地文件(`embed_metadata: true`);完成后原远程歌曲记录会转为本地歌曲,不再需要在线解析。
5. 进度对话框显示登记/下载两阶段计数、当前文件、失败明细;支持后台运行与取消。未配置本地音乐目录(`music_path`)时会给出明确失败提示。

## 开发

```bash
npm install
npm run dev            # watch + auto-upload to local Songloft
npm run build          # produce dist/openlist.jsplugin.zip
npm run validate       # verify plugin.json hashes
npm run version:set    # 生成带时分与字母后缀的版本号并写入 plugin.json/package.json
```

版本号格式为 `YYYY.M.D.HHMM<字母>`(如 `2026.12.29.2031A`),同一分钟内多次构建可用 `node scripts/version.mjs --set --letter=B` 递增字母区分。

测试脚本位于上层 `../test-harness/`(使用 esbuild 将 TS 源码打包为 CJS 后在 Node/jsdom 中直接运行),覆盖扫描、后台任务、复制到本地、自动建歌单、定时任务、路由、播放、歌词、内嵌标签/时长解析、超大内嵌封面精准提取与压缩回传缓存、服务器改密、预加载、同目录直链预热与前端 UI(共 87 项)。

要求宿主版本 ≥ 2.9.5。

## 结构

```
src/                     # 后端(QuickJS 沙箱)
├── main.ts              # 插件入口
├── router.ts            # 路由注册表
├── routes/              # configs / browser / search / playback / proxy / jobs / schedules / preload
└── services/            # openlist-client(REST + token 缓存)/ stream(直链)/ folder-scan(递归扫描)/
                         # jobs(后台任务+自动建歌单)/ schedules(定时调度)/ playlist-target(歌单标识与原子替换)/
                         # playlist-sync(定期拉取歌单)/ embedded-tags(内嵌标签解析)/
                         # embedded-cover(内嵌封面定位)/ embedded-lyrics(音频内嵌歌词解析)/
                         # cover-store(封面精准提取与 LRU 缓存)/ preload(直链与封面内存预热)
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
