// 后台任务 — 文件夹批量入库 / 建歌单 / 复制到本地音乐目录
//
// 设计要点:
// - 同一时刻只允许一个活动任务:导入/下载都较重,串行避免打满宿主与网盘
// - 状态机按「一步一个 I/O」推进,每步之间用 setTimeout 让出事件循环,
//   便于汇报进度、响应取消、保持插件活跃
// - 活动任务摘要节流持久化到 storage:插件被驱逐/重启后,恢复时标记为中断,
//   前端轮询能拿到明确的失败原因而不是永远转圈
// - 导入走宿主桥接 songloft.songs.create(自动带 plugin_entry_path、按 dedup_key 去重),
//   复制走 songloft.songs.download(target_dir 留空即本地音乐根目录,
//   path_template 的普通文字段用来保留网盘的文件夹层级)

import type { OpenListConfig } from '../types'
import { stripExtension } from '../types'
import { getConfig } from '../config'
import { readAudioHead } from './stream'
import { extractEmbeddedTags } from './embedded-tags'
import { inspectEmbeddedCover } from './embedded-cover'
import { extractAudioDuration } from './audio-duration'
import { ensurePlaylistTarget, playlistMarker, setPlaylistMembers } from './playlist-target'
import {
  FolderScanner,
  SCAN_MAX_DIRS,
  SCAN_MAX_FILES,
  type ScanSource,
  type ScannedAudioFile,
} from './folder-scan'

export type JobType = 'import' | 'playlist' | 'copy'
export type JobStatus = 'scanning' | 'running' | 'done' | 'failed' | 'cancelled'
export type JobPhase = 'scan' | 'import' | 'playlist' | 'download' | 'finish'

export interface JobError {
  name: string
  error: string
}

/** 返回给前端的任务视图(纯数据,无内部运行时字段) */
export interface JobView {
  id: string
  type: JobType
  configName: string
  status: JobStatus
  phase: JobPhase
  createdAt: number
  updatedAt: number
  finishedAt: number
  /** 已扫描目录数 */
  scannedDirs: number
  /** 已列出条目数 */
  scannedEntries: number
  /** 扫描发现的音频文件数(随扫描增长,扫描结束后等于 total) */
  discovered: number
  /** 扫描结束后待处理总数 */
  total: number
  /** 复制任务已登记为远程歌曲的数量(仅复制任务导入阶段使用) */
  registered: number
  /** 成功处理数(入库 / 加入歌单 / 下载到本地) */
  done: number
  /** 失败数 */
  failed: number
  /** 跳过数(复制时已是本地歌曲) */
  skipped: number
  /** 因默认过滤规则跳过的目录数(attachments 等) */
  skippedDirs: number
  /** 当前处理中的条目名 */
  current: string
  /** 复制任务的目标文件夹名(本地音乐目录下) */
  targetFolder: string
  /** 歌单任务的目标歌单 */
  playlistId: number
  playlistName: string
  playlistAdded: number
  playlistSkipped: number
  /** 复制任务首个成功落盘路径(提示用户文件在哪) */
  samplePath: string
  /** 完成时的补充说明(如未找到音频文件) */
  message: string
  /** 失败原因 */
  error: string
  warningCount: number
  warnings: string[]
  errors: JobError[]
}

export interface StartJobInput {
  type: JobType
  configName: string
  items: ScanSource[]
  playlistId?: number
  playlistName?: string
  targetFolder?: string
}

/** 带 HTTP 状态码的启动校验错误,路由层据此返回 400/409/501 */
export class JobStartError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

interface DownloadEntry {
  id: number
  file: ScannedAudioFile
}

interface JobRecord extends JobView {
  items: ScanSource[]
  cancelRequested: boolean
  scanner: FolderScanner | null
  files: ScannedAudioFile[]
  /** 已入库的歌曲记录(与 files 对应,供歌单/下载阶段使用) */
  created: DownloadEntry[]
  importIndex: number
  playlistIndex: number
  playlistReady: boolean
  downloads: DownloadEntry[]
  downloadIndex: number
  /** 只选了一个文件夹时,复制路径不再重复包一层文件夹名 */
  singleDirSource: boolean
  stepBusy: boolean
  lastPersistAt: number
}

const ACTIVE_JOB_KEY = 'openlist_active_job'
const IMPORT_BATCH_SIZE = 25
const IMPORT_PROBE_CONCURRENCY = 6
const PLAYLIST_BATCH_SIZE = 100
/** 下载并发数:网盘下载单文件延迟高,并发下载可显著缩短整体耗时 */
export const DOWNLOAD_CONCURRENCY = 4
const STEP_DELAY_MS = 0
const PERSIST_INTERVAL_MS = 1500
const MAX_KEPT_JOBS = 10
const MAX_JOB_ERRORS = 10
const MAX_JOB_WARNINGS = 5

const jobs = new Map<string, JobRecord>()
let activeJobId = ''
let jobSeq = 0

function newJobId(): string {
  jobSeq++
  return `j${Date.now().toString(36)}${jobSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

function isTerminal(status: JobStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'cancelled'
}

function errMsg(e: unknown): string {
  return String((e as Error)?.message || e)
}

/**
 * 文件名回退解析:网盘里同时存在「歌名 - 歌手」和「歌手 - 歌名」两种命名,
 * 优先用所在目录名(常为歌手名)判断左右归属;无法判断时按「歌名 - 歌手」处理。
 * 真实标题/歌手优先由 buildSongInputAsync 从音频内嵌标签读取。
 */
export function parseFilename(baseName: string, dirName = ''): { title: string; artist: string } {
  const decoded = baseName.includes('+') ? baseName.replace(/\+/g, ' ') : baseName
  const idx = decoded.indexOf(' - ')
  if (idx > 0) {
    const left = decoded.substring(0, idx).trim()
    const right = decoded.substring(idx + 3).trim()
    const dir = dirName.trim()
    if (dir && right === dir) return { title: left, artist: right }
    if (dir && left === dir) return { artist: left, title: right }
    return { title: left, artist: right }
  }
  const dash = decoded.indexOf('-')
  if (dash > 0 && !/\s/.test(decoded)) {
    return { title: decoded.substring(dash + 1).trim(), artist: decoded.substring(0, dash).trim() }
  }
  return { artist: '', title: decoded }
}

/** 插件歌词代理地址:优先同名 .lrc,找不到时回退音频内嵌歌词 */
export function buildLyricUrl(configName: string, path: string): string {
  return `/api/v1/jsplugin/openlist/api/lyric?configName=${encodeURIComponent(configName)}&path=${encodeURIComponent(path)}`
}

/** 插件封面代理地址:优先 thumb,回退精准 Range 提取的音频内嵌封面(兼容超大图) */
export function buildCoverUrl(configName: string, path: string): string {
  return `/api/v1/jsplugin/openlist/api/cover?configName=${encodeURIComponent(configName)}&path=${encodeURIComponent(path)}`
}

export function buildSongInput(configName: string, file: ScannedAudioFile) {
  const base = stripExtension(file.name)
  const parent = file.path.substring(0, file.path.lastIndexOf('/'))
  const dirName = parent.substring(parent.lastIndexOf('/') + 1)
  const meta = parseFilename(base, dirName)
  return {
    title: meta.title || file.name,
    artist: meta.artist || configName,
    album: '',
    coverUrl: '',
    duration: 0,
    sourceData: JSON.stringify({ configName, path: file.path }),
    dedupKey: `openlist_${configName}_${file.path}`,
    lyricSource: 'url',
    lyricRemoteUrl: buildLyricUrl(configName, file.path),
  }
}

/** 并发受限的 map,避免批量探测标签时打满网盘与宿主 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let idx = 0
  const workers = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: workers }, async () => {
    while (idx < items.length) {
      const i = idx++
      out[i] = await fn(items[i])
    }
  }))
  return out
}

/** 读取音频头部内嵌 TITLE/ARTIST/ALBUM,失败时安全回退到文件名解析 */
export async function buildSongInputAsync(configName: string, file: ScannedAudioFile) {
  const input = buildSongInput(configName, file)
  try {
    const config = await getConfig(configName)
    if (!config) return input
    const head = await readAudioHead(config, file.path, 128 * 1024)
    const tags = extractEmbeddedTags(head)
    if (tags.title) input.title = tags.title
    if (tags.artist) input.artist = tags.artist
    if (tags.album) input.album = tags.album
    // 自行解析时长(FLAC/MP3),避免宿主因 duration=0 在后台逐首探测音频
    const duration = extractAudioDuration(head, file.size || 0)
    if (duration > 0) input.duration = duration
    // 内嵌封面统一指向插件封面代理:按需精准 Range 提取,宿主探测不再因头部上限漏掉大图
    if (inspectEmbeddedCover(head)) input.coverUrl = buildCoverUrl(configName, file.path)
  } catch { /* 标签不可读时用文件名回退,不中断入库 */ }
  return input
}

/**
 * 路径模板文字段清洗:
 * 宿主模板解析禁止 `..` / `//` / 以 `/` 开头,并把 `{xxx}` 当占位符,
 * 因此目录名里的花括号、连续点号、斜杠统一替换成下划线。
 */
function safeSegment(raw: string): string {
  let s = String(raw || '').trim()
  s = s.replace(/[{}]/g, '_').replace(/[\\/]/g, '_').replace(/\.{2,}/g, '_')
  if (!s || /^\.+$/.test(s)) return '未命名'
  return s
}

function toView(job: JobRecord): JobView {
  return {
    id: job.id,
    type: job.type,
    configName: job.configName,
    status: job.status,
    phase: job.phase,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
    scannedDirs: job.scannedDirs,
    scannedEntries: job.scannedEntries,
    discovered: job.discovered,
    total: job.total,
    registered: job.registered,
    done: job.done,
    failed: job.failed,
    skipped: job.skipped,
    skippedDirs: job.skippedDirs,
    current: job.current,
    targetFolder: job.targetFolder,
    playlistId: job.playlistId,
    playlistName: job.playlistName,
    playlistAdded: job.playlistAdded,
    playlistSkipped: job.playlistSkipped,
    samplePath: job.samplePath,
    message: job.message,
    error: job.error,
    warningCount: job.warningCount,
    warnings: job.warnings.slice(),
    errors: job.errors.slice(),
  }
}

function recordError(job: JobRecord, name: string, error: string): void {
  if (job.errors.length >= MAX_JOB_ERRORS) job.errors.shift()
  job.errors.push({ name, error })
}

function recordWarnings(job: JobRecord, warnings: string[]): void {
  job.warnings = warnings.slice(-MAX_JOB_WARNINGS)
}

function finishDone(job: JobRecord, message = ''): void {
  job.status = 'done'
  job.phase = 'finish'
  job.current = ''
  job.message = message
  job.finishedAt = Date.now()
}

function finishFailed(job: JobRecord, error: string): void {
  job.status = 'failed'
  job.phase = 'finish'
  job.current = ''
  job.error = error
  job.finishedAt = Date.now()
}

function finishCancelled(job: JobRecord): void {
  job.status = 'cancelled'
  job.phase = 'finish'
  job.current = ''
  job.finishedAt = Date.now()
}

function buildCopyPathTemplate(job: JobRecord, file: ScannedAudioFile): string {
  const segs: string[] = [safeSegment(job.targetFolder)]
  // 多选(多个文件夹/散选文件)时,每个文件夹各占一层,避免不同来源的同名子目录混在一起
  if (!job.singleDirSource && file.rootName) segs.push(safeSegment(file.rootName))
  if (file.relDir) {
    for (const part of file.relDir.split('/')) segs.push(safeSegment(part))
  }
  segs.push('{title}')
  return segs.join('/')
}

// ===== 状态机各阶段 =====

async function advanceScan(job: JobRecord): Promise<void> {
  const scanner = job.scanner
  if (!scanner) {
    finishDone(job, '所选内容中没有找到音频文件')
    return
  }
  const more = await scanner.step()
  job.scannedDirs = scanner.dirs
  job.scannedEntries = scanner.entries
  job.discovered = scanner.files.length
  job.skippedDirs = scanner.skippedDirs
  job.current = scanner.current
  job.warningCount = scanner.warningCount
  recordWarnings(job, scanner.warnings)

  if (more) return

  job.files = scanner.files
  job.total = job.files.length
  job.discovered = job.files.length
  job.current = ''
  job.scanner = null
  if (job.files.length === 0) {
    const skippedNote = scanner.skippedDirs ? `（已默认跳过 ${scanner.skippedDirs} 个 attachments 附件目录）` : ''
    finishDone(job, scanner.truncated
      ? `已达到扫描上限（${SCAN_MAX_DIRS} 个文件夹 / ${SCAN_MAX_FILES} 个音频），未找到音频文件`
      : `未找到音频文件（所选文件夹为空或不含支持的音频格式）${skippedNote}`)
    return
  }
  job.phase = 'import'
  job.status = 'running'
}

async function advanceImport(job: JobRecord): Promise<void> {
  if (job.importIndex >= job.files.length) {
    afterImport(job)
    return
  }
  const batch = job.files.slice(job.importIndex, job.importIndex + IMPORT_BATCH_SIZE)
  try {
    const inputs = await mapLimit(batch, IMPORT_PROBE_CONCURRENCY, f => buildSongInputAsync(job.configName, f))
    // 插件已自行读取内嵌 TITLE/ARTIST/ALBUM 与封面地址,关闭宿主导入即后台探测,
    // 否则 1798 首会在后台持续拉取音频头/封面,把 OpenList 与插件沙箱打满,拖慢播放与列表渲染
    const createSongs = songloft.songs.create as unknown as (
      inputs: unknown[],
      options?: { probeMetadata?: boolean },
    ) => Promise<unknown>
    const created = await createSongs(inputs, { probeMetadata: false })
    const list = Array.isArray(created) ? created : []
    let ok = 0
    for (let i = 0; i < batch.length; i++) {
      const id = (list[i] as { id?: number } | undefined)?.id
      if (typeof id === 'number' && id > 0) {
        job.created.push({ id, file: batch[i] })
        ok++
      }
    }
    // 复制任务的 done 只统计真正下载到本地的数量,登记阶段单独计入 registered
    if (job.type === 'copy') job.registered += ok
    else job.done += ok
    if (ok < batch.length) job.failed += batch.length - ok
  } catch (e) {
    // 首批就失败通常是权限/宿主能力/服务端异常,直接终止任务给出明确原因;
    // 后续批次失败只记录,继续处理剩余歌曲。
    if (job.done === 0 && job.importIndex === 0) throw e
    job.failed += batch.length
    recordError(job, batch[0].name, errMsg(e))
  }
  job.importIndex += batch.length
  job.current = batch[batch.length - 1]?.name || ''
  if (job.importIndex >= job.files.length) afterImport(job)
}

/** 直接入库后自动建歌单时,用所选文件夹(或首个文件的父目录)作为稳定关联路径 */
function autoPlaylistRoot(job: JobRecord): string {
  if (job.items.length === 1) {
    const it = job.items[0]
    if (it.type === 'directory') return it.path
    const slash = it.path.lastIndexOf('/')
    return slash > 0 ? it.path.substring(0, slash) : '/'
  }
  const paths = job.files.map(f => f.path)
  if (!paths.length) return job.items[0]?.path || '/'
  let prefix = paths[0]
  for (let i = 1; i < paths.length && prefix.length > 1; i++) {
    const p = paths[i]
    let k = 0
    while (k < prefix.length && k < p.length && prefix[k] === p[k]) k++
    const slash = prefix.lastIndexOf('/', k)
    prefix = slash > 0 ? prefix.substring(0, slash) : '/'
  }
  return prefix || '/'
}

function autoPlaylistName(job: JobRecord, root: string): string {
  const seg = root.split('/').filter(Boolean).pop()
  return seg || job.configName || 'OpenList'
}

function afterImport(job: JobRecord): void {
  job.current = ''
  if (job.type === 'playlist') {
    job.phase = 'playlist'
    job.playlistReady = job.playlistId > 0
    job.playlistIndex = 0
  } else if (job.type === 'copy') {
    // 远程歌曲记录已就绪,逐个下载到本地音乐目录
    job.downloads = job.created.slice()
    job.downloadIndex = 0
    job.phase = 'download'
  } else {
    // 直接入库也自动创建/更新对应文件夹歌单,与定期拉取歌单共用 marker
    const root = autoPlaylistRoot(job)
    job.playlistId = 0
    job.playlistReady = false
    job.playlistName = job.playlistName || autoPlaylistName(job, root)
    job.playlistIndex = 0
    job.phase = 'playlist'
  }
}

async function advancePlaylist(job: JobRecord): Promise<void> {
  // 直接入库:按 marker 幂等创建/更新歌单,原子替换成员,无需手动点进歌单页
  if (job.type === 'import') {
    const root = autoPlaylistRoot(job)
    if (!job.playlistName) job.playlistName = autoPlaylistName(job, root)
    if (!job.playlistReady) {
      job.playlistId = await ensurePlaylistTarget(job.playlistName, playlistMarker(job.configName, root))
      job.playlistReady = true
      job.current = `歌单「${job.playlistName}」`
      return
    }
    const ids = job.created.map(c => c.id)
    const diff = await setPlaylistMembers(job.playlistId, ids)
    job.playlistAdded = diff.added
    job.playlistSkipped = Math.max(0, ids.length - diff.added)
    finishDone(
      job,
      `已自动${diff.same ? '更新' : '创建/更新'}歌单「${job.playlistName}」：${ids.length} 首`
      + (diff.removed ? `，移除 ${diff.removed}` : ''),
    )
    return
  }

  if (!job.playlistReady) {
    if (!job.playlistName) throw new Error('缺少歌单名称')
    const pl = await songloft.playlists.create({
      name: job.playlistName,
      description: 'Imported from OpenList',
      type: 'normal',
    })
    const id = (pl as { id?: number })?.id
    if (typeof id !== 'number' || id <= 0) throw new Error('创建歌单失败')
    job.playlistId = id
    job.playlistReady = true
    job.current = `歌单「${job.playlistName}」`
    return
  }

  // 已有歌单但前端没带名字时,补查一次用于结果提示
  if (!job.playlistName && job.playlistId > 0 && typeof songloft.playlists.getById === 'function') {
    try {
      const pl = await songloft.playlists.getById(job.playlistId)
      if (pl && pl.name) job.playlistName = pl.name
    } catch { /* 仅影响展示,忽略 */ }
  }

  const songIds = job.created.map(c => c.id)
  if (job.playlistIndex >= songIds.length) {
    finishDone(job)
    return
  }
  const batch = songIds.slice(job.playlistIndex, job.playlistIndex + PLAYLIST_BATCH_SIZE)
  const res = await songloft.playlists.addSongs(job.playlistId, batch)
  job.playlistAdded += Number((res as { added?: number })?.added || 0)
  job.playlistSkipped += Number((res as { skipped?: number })?.skipped || 0)
  job.playlistIndex += batch.length
  job.current = job.playlistName ? `歌单「${job.playlistName}」` : '歌单'
  if (job.playlistIndex >= songIds.length) finishDone(job)
}

type DownloadOutcome =
  | { kind: 'done'; path: string }
  | { kind: 'skipped'; path: string }
  | { kind: 'failed'; error: string }
  | { kind: 'fatal'; error: Error }

/**
 * 处理单个下载条目(只读状态、不修改计数),便于并发执行后统一结算。
 * 系统性错误(未配置 music_path / 无权限 / 宿主不支持)标记为 fatal,
 * 由调用方在首批全部失败时终止任务。
 */
async function runDownloadEntry(job: JobRecord, entry: DownloadEntry): Promise<DownloadOutcome> {
  const file = entry.file
  try {
    const current = await songloft.songs.getById(entry.id)
    if (!current) return { kind: 'failed', error: '歌曲记录不存在' }
    if (current.type === 'local') {
      // 之前已经复制过(去重命中本地歌曲),不重复下载
      return { kind: 'skipped', path: current.file_path || '' }
    }
    if (current.type !== 'remote') {
      return { kind: 'failed', error: `歌曲类型不支持下载: ${current.type}` }
    }
    const template = buildCopyPathTemplate(job, file)
    const res = await songloft.songs.download(entry.id, {
      target_dir: '',
      path_template: template,
      embed_metadata: true,
    })
    if (res && res.status && res.status !== 'ok') {
      return { kind: 'failed', error: res.error || `下载失败(${res.status})` }
    }
    return { kind: 'done', path: (res && res.path) || '' }
  } catch (e) {
    const msg = errMsg(e)
    if (/music_path|permission denied|not supported|不支持|not configured/i.test(msg)) {
      if (/music_path/i.test(msg) && /not configured/i.test(msg)) {
        return { kind: 'fatal', error: new Error('未配置本地音乐目录（music_path），请先在 Songloft 设置中配置本地音乐目录') }
      }
      return { kind: 'fatal', error: e instanceof Error ? e : new Error(msg) }
    }
    return { kind: 'failed', error: msg }
  }
}

async function advanceDownload(job: JobRecord): Promise<void> {
  if (job.downloadIndex >= job.downloads.length) {
    finishDone(job)
    return
  }
  const batch = job.downloads.slice(job.downloadIndex, job.downloadIndex + DOWNLOAD_CONCURRENCY)
  job.downloadIndex += batch.length
  job.current = batch.length > 1
    ? `${batch[0].file.name} 等 ${batch.length} 个文件`
    : batch[0].file.name

  const outcomes = await Promise.all(batch.map(entry => runDownloadEntry(job, entry)))

  const fatals: { name: string; error: Error }[] = []
  for (let i = 0; i < batch.length; i++) {
    const o = outcomes[i]
    const name = batch[i].file.name
    if (o.kind === 'done') {
      job.done++
      if (!job.samplePath && o.path) job.samplePath = o.path
    } else if (o.kind === 'skipped') {
      job.skipped++
      if (!job.samplePath && o.path) job.samplePath = o.path
    } else if (o.kind === 'failed') {
      job.failed++
      recordError(job, name, o.error)
    } else {
      fatals.push({ name, error: o.error })
    }
  }

  if (fatals.length > 0) {
    // 还没有任何成功/跳过记录时,系统性错误直接终止任务并给出明确原因;
    // 已有成功记录后,把系统性错误当作普通失败计入,继续处理剩余歌曲。
    if (job.done === 0 && job.skipped === 0 && job.failed === 0) throw fatals[0].error
    for (const f of fatals) {
      job.failed++
      recordError(job, f.name, f.error.message)
    }
  }

  if (job.downloadIndex >= job.downloads.length) finishDone(job)
}

async function advanceJob(job: JobRecord): Promise<void> {
  switch (job.phase) {
    case 'scan':
      await advanceScan(job)
      return
    case 'import':
      await advanceImport(job)
      return
    case 'playlist':
      await advancePlaylist(job)
      return
    case 'download':
      await advanceDownload(job)
      return
  }
}

// ===== 调度与持久化 =====

async function persistNow(job: JobRecord): Promise<void> {
  job.lastPersistAt = Date.now()
  try {
    await songloft.storage.set(ACTIVE_JOB_KEY, JSON.stringify(toView(job)))
  } catch (e) {
    songloft.log.warn(`[OpenList] persist job failed: ${errMsg(e)}`)
  }
}

async function persistThrottled(job: JobRecord): Promise<void> {
  if (Date.now() - job.lastPersistAt < PERSIST_INTERVAL_MS) return
  await persistNow(job)
}

async function finalizeJob(job: JobRecord): Promise<void> {
  if (activeJobId === job.id) activeJobId = ''
  try {
    await songloft.storage.delete(ACTIVE_JOB_KEY)
  } catch { /* 忽略 */ }
  songloft.log.info(
    `[OpenList] job ${job.id} (${job.type}) ${job.status}: done=${job.done} skipped=${job.skipped} failed=${job.failed}` +
    (job.error ? ` error=${job.error}` : '')
  )
}

function scheduleJob(jobId: string, delay: number): void {
  setTimeout(() => { void runJobStep(jobId) }, delay)
}

async function runJobStep(jobId: string): Promise<void> {
  const job = jobs.get(jobId)
  if (!job || job.stepBusy || isTerminal(job.status)) return

  if (job.cancelRequested) {
    finishCancelled(job)
    job.updatedAt = Date.now()
    await finalizeJob(job)
    return
  }

  job.stepBusy = true
  try {
    await advanceJob(job)
  } catch (e) {
    songloft.log.error(`[OpenList] job ${job.id} failed: ${errMsg(e)}`)
    finishFailed(job, errMsg(e))
  } finally {
    job.stepBusy = false
    job.updatedAt = Date.now()
  }

  if (isTerminal(job.status)) {
    await finalizeJob(job)
    return
  }
  await persistThrottled(job)
  scheduleJob(jobId, STEP_DELAY_MS)
}

function pruneJobs(): void {
  if (jobs.size <= MAX_KEPT_JOBS) return
  const terminalIds: string[] = []
  for (const [id, j] of jobs) {
    if (isTerminal(j.status) && id !== activeJobId) terminalIds.push(id)
  }
  while (jobs.size > MAX_KEPT_JOBS && terminalIds.length > 0) {
    const id = terminalIds.shift() as string
    jobs.delete(id)
  }
}

// ===== 对外 API =====

function ensureCapabilities(input: StartJobInput): void {
  if (typeof songloft.songs?.create !== 'function') {
    throw new JobStartError('当前宿主版本不支持批量入库，请升级 Songloft', 501)
  }
  if (input.type === 'copy' && typeof songloft.songs?.download !== 'function') {
    throw new JobStartError('当前宿主版本不支持下载到本地，请升级 Songloft', 501)
  }
  if (input.type === 'playlist') {
    if (typeof songloft.playlists?.addSongs !== 'function' ||
      (!input.playlistId && typeof songloft.playlists?.create !== 'function')) {
      throw new JobStartError('当前宿主版本不支持歌单写入，请升级 Songloft', 501)
    }
  }
}

function defaultTargetFolder(input: StartJobInput): string {
  const dirs = input.items.filter(i => i.type === 'directory')
  if (input.items.length === 1 && dirs.length === 1) return dirs[0].name
  return `OpenList_${input.configName}`
}

export async function startJob(input: StartJobInput, config: OpenListConfig): Promise<JobView> {
  const active = activeJobId ? jobs.get(activeJobId) : undefined
  if (active && !isTerminal(active.status)) {
    throw new JobStartError('已有任务正在进行中，请等待完成或取消后再试', 409)
  }
  ensureCapabilities(input)

  const now = Date.now()
  const singleDirSource = input.items.length === 1 && input.items[0].type === 'directory'
  const targetFolder = input.type === 'copy'
    ? safeSegment(input.targetFolder || defaultTargetFolder(input))
    : ''

  const job: JobRecord = {
    id: newJobId(),
    type: input.type,
    configName: config.name,
    status: 'scanning',
    phase: 'scan',
    createdAt: now,
    updatedAt: now,
    finishedAt: 0,
    scannedDirs: 0,
    scannedEntries: 0,
    discovered: 0,
    total: 0,
    registered: 0,
    done: 0,
    failed: 0,
    skipped: 0,
    skippedDirs: 0,
    current: '',
    targetFolder,
    playlistId: input.playlistId && input.playlistId > 0 ? input.playlistId : 0,
    playlistName: (input.playlistName || '').trim(),
    playlistAdded: 0,
    playlistSkipped: 0,
    samplePath: '',
    message: '',
    error: '',
    warningCount: 0,
    warnings: [],
    errors: [],
    items: input.items.slice(),
    cancelRequested: false,
    scanner: new FolderScanner(config, input.items),
    files: [],
    created: [],
    importIndex: 0,
    playlistIndex: 0,
    playlistReady: false,
    downloads: [],
    downloadIndex: 0,
    singleDirSource,
    stepBusy: false,
    lastPersistAt: 0,
  }

  jobs.set(job.id, job)
  activeJobId = job.id
  pruneJobs()
  await persistNow(job)
  songloft.log.info(`[OpenList] job ${job.id} started: type=${job.type} items=${job.items.length} target=${job.targetFolder || '-'}`)
  scheduleJob(job.id, 0)
  return toView(job)
}

export function getJob(id: string): JobView | null {
  const job = jobs.get(id)
  return job ? toView(job) : null
}

export function getActiveJob(): JobView | null {
  if (!activeJobId) return null
  const job = jobs.get(activeJobId)
  if (!job || isTerminal(job.status)) return null
  return toView(job)
}

export function cancelJob(id: string): JobView | null {
  const job = jobs.get(id)
  if (!job) return null
  if (!isTerminal(job.status)) job.cancelRequested = true
  return toView(job)
}

/**
 * 插件启动时恢复:上次未结束的任务因进程/VM 重启已无法继续,
 * 标记为失败并保留在任务表里,前端轮询能拿到明确原因。
 */
export async function restoreJobs(): Promise<void> {
  try {
    const raw = await songloft.storage.get(ACTIVE_JOB_KEY)
    if (!raw) return
    await songloft.storage.delete(ACTIVE_JOB_KEY)
    const view = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<JobView> | null
    if (!view || typeof view.id !== 'string' || isTerminal(view.status as JobStatus)) return

    const now = Date.now()
    const job: JobRecord = {
      id: view.id,
      type: (view.type as JobType) || 'import',
      configName: view.configName || '',
      status: 'failed',
      phase: 'finish',
      createdAt: view.createdAt || now,
      updatedAt: now,
      finishedAt: now,
      scannedDirs: view.scannedDirs || 0,
      scannedEntries: view.scannedEntries || 0,
      discovered: view.discovered || 0,
      total: view.total || 0,
      registered: view.registered || 0,
      done: view.done || 0,
      failed: view.failed || 0,
      skipped: view.skipped || 0,
      skippedDirs: view.skippedDirs || 0,
      current: '',
      targetFolder: view.targetFolder || '',
      playlistId: view.playlistId || 0,
      playlistName: view.playlistName || '',
      playlistAdded: view.playlistAdded || 0,
      playlistSkipped: view.playlistSkipped || 0,
      samplePath: view.samplePath || '',
      message: '',
      error: '插件已重启，任务中断，请重新发起',
      warningCount: view.warningCount || 0,
      warnings: Array.isArray(view.warnings) ? view.warnings : [],
      errors: Array.isArray(view.errors) ? view.errors : [],
      items: [],
      cancelRequested: false,
      scanner: null,
      files: [],
      created: [],
      importIndex: 0,
      playlistIndex: 0,
      playlistReady: false,
      downloads: [],
      downloadIndex: 0,
      singleDirSource: false,
      stepBusy: false,
      lastPersistAt: 0,
    }
    jobs.set(job.id, job)
    pruneJobs()
    songloft.log.warn(`[OpenList] restored interrupted job ${job.id}`)
  } catch (e) {
    songloft.log.warn(`[OpenList] restoreJobs failed: ${errMsg(e)}`)
  }
}
