// 递归扫描远程目录 — 收集所选文件夹/文件下的全部音频文件
//
// 设计为可逐步推进的扫描器(FolderScanner.step): 每次 step 并发列出最多
// SCAN_CONCURRENCY 个目录,由任务运行器在步骤之间让出事件循环,便于汇报进度、响应取消。
// 仅依赖 openlist-client.listFiles,不访问宿主 API。
//
// 默认过滤规则:
// - 跳过名为 attachments 的目录(任意层级,不区分大小写): 很多网盘会生成该目录且塞满空文件
// - 跳过 0 字节的音频文件(空壳文件)
// - 跳过 macOS AppleDouble 资源文件(._xxx.mp3)

import type { OpenListConfig } from '../types'
import { isAudioFile } from '../types'
import { listFiles } from './openlist-client'

/** 浏览器里选中的条目(目录或音频文件) */
export interface ScanSource {
  /** 远端完整路径,如 /music/周杰伦 */
  path: string
  /** 条目名 */
  name: string
  type: 'directory' | 'file'
  /** 文件大小(散选文件时携带,目录不需要) */
  size?: number
}

/** 扫描得到的音频文件 */
export interface ScannedAudioFile {
  /** 远端完整路径 */
  path: string
  /** 文件名(含扩展名) */
  name: string
  size: number
  /** 相对所选顶层文件夹的子目录,以 / 分隔;顶层为空串 */
  relDir: string
  /** 所属的所选顶层文件夹名;散选文件为空串 */
  rootName: string
}

export interface ScanProgress {
  dirs: number
  entries: number
  discovered: number
  current: string
}

/** 单次扫描上限 — 防止异常目录树(软链接环/超大数据集)拖垮 QuickJS */
export const SCAN_MAX_DIRS = 10000
export const SCAN_MAX_FILES = 20000
/** 每次 step 并发列目录数(网盘列表接口延迟较高,并发可明显加快大文件夹扫描) */
export const SCAN_CONCURRENCY = 4
/** 扫描时单个目录最多翻页数(每页 1000,足以覆盖超大目录) */
const LIST_MAX_PAGES = 100
/** 最多保留的告警条数(其余只计数) */
const MAX_WARNINGS = 20
/** 默认跳过的目录名(小写比较) */
const SKIPPED_DIR_NAMES = new Set(['attachments'])

interface DirTask {
  path: string
  relDir: string
  rootName: string
}

function joinRel(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name
}

/** 跳过 macOS 在网盘上生成的 AppleDouble 资源文件(._xxx.mp3) */
function isJunkAudio(name: string): boolean {
  return name.startsWith('._')
}

/** 默认跳过的目录(attachments 等,大小写不敏感) */
export function isSkippedDir(name: string): boolean {
  return SKIPPED_DIR_NAMES.has(String(name || '').trim().toLowerCase())
}

export class FolderScanner {
  readonly files: ScannedAudioFile[] = []
  readonly warnings: string[] = []
  /** 已扫描的目录数(含顶层目录) */
  dirs = 0
  /** 已列出的条目总数 */
  entries = 0
  /** 告警总数(可能大于 warnings.length) */
  warningCount = 0
  /** 是否因超过上限而提前截断 */
  truncated = false
  /** 因命中默认跳过规则而未进入的目录数(attachments) */
  skippedDirs = 0
  /** 因 0 字节而跳过的音频文件数 */
  skippedEmptyFiles = 0

  private queue: DirTask[] = []
  private qi = 0
  private seenDirs = new Set<string>()
  private seenFiles = new Set<string>()
  private finished = false

  constructor(private config: OpenListConfig, sources: ScanSource[]) {
    for (const s of sources) {
      if (s.type === 'file') {
        if (isAudioFile(s.name)) this.addFile(s.path, s.name, s.size, '', '')
      } else if (isSkippedDir(s.name)) {
        this.skippedDirs++
      } else if (!this.seenDirs.has(s.path)) {
        this.seenDirs.add(s.path)
        this.queue.push({ path: s.path, relDir: '', rootName: s.name })
      }
    }
    if (this.queue.length === 0) this.finished = true
  }

  get done(): boolean {
    return this.finished || this.qi >= this.queue.length
  }

  /** 当前(或下一个)待扫描目录路径,用于进度展示 */
  get current(): string {
    if (this.done) return ''
    const t = this.queue[this.qi]
    return t ? t.path : ''
  }

  progress(): ScanProgress {
    return {
      dirs: this.dirs,
      entries: this.entries,
      discovered: this.files.length,
      current: this.current,
    }
  }

  private addFile(path: string, name: string, size: number | undefined, relDir: string, rootName: string): void {
    if (isJunkAudio(name)) return
    // 明确为 0 字节的音频视为空壳文件跳过;未提供大小时不做判断
    if (size === 0) {
      this.skippedEmptyFiles++
      return
    }
    if (this.seenFiles.has(path)) return
    this.seenFiles.add(path)
    this.files.push({ path, name, size: size || 0, relDir, rootName })
  }

  private warn(msg: string): void {
    this.warningCount++
    if (this.warnings.length < MAX_WARNINGS) this.warnings.push(msg)
  }

  private hitLimit(): boolean {
    if (this.files.length >= SCAN_MAX_FILES) {
      this.truncated = true
      this.warn(`音频数量超过上限 ${SCAN_MAX_FILES}，仅处理已发现的部分`)
      return true
    }
    if (this.dirs >= SCAN_MAX_DIRS) {
      this.truncated = true
      this.warn(`文件夹数量超过上限 ${SCAN_MAX_DIRS}，仅处理已扫描的部分`)
      return true
    }
    return false
  }

  /**
   * 处理一批目录(最多 SCAN_CONCURRENCY 个并发 fs/list)。返回是否还有后续步骤。
   * 结果按队列顺序合并,保证发现顺序稳定;单个目录读取失败只记告警,不中断整体扫描。
   */
  async step(): Promise<boolean> {
    if (this.done) return false
    if (this.hitLimit()) {
      this.finished = true
      return false
    }

    const batch: DirTask[] = []
    while (batch.length < SCAN_CONCURRENCY && this.qi < this.queue.length) {
      if (this.dirs >= SCAN_MAX_DIRS) {
        this.truncated = true
        this.warn(`文件夹数量超过上限 ${SCAN_MAX_DIRS}，仅处理已扫描的部分`)
        break
      }
      batch.push(this.queue[this.qi++])
      this.dirs++
    }
    if (batch.length === 0) {
      this.finished = true
      return false
    }

    const results = await Promise.all(batch.map(async (dir) => {
      try {
        return { dir, items: await listFiles(this.config, dir.path, LIST_MAX_PAGES), error: '' }
      } catch (e) {
        return { dir, items: [], error: String((e as Error)?.message || e) }
      }
    }))

    let hitFiles = false
    for (const r of results) {
      if (r.error) {
        this.warn(`无法读取目录 ${r.dir.path}: ${r.error}`)
        continue
      }
      this.entries += r.items.length
      for (const item of r.items) {
        if (item.isDir) {
          if (isSkippedDir(item.name)) {
            this.skippedDirs++
            continue
          }
          if (this.seenDirs.has(item.path)) continue
          this.seenDirs.add(item.path)
          this.queue.push({
            path: item.path,
            relDir: joinRel(r.dir.relDir, item.name),
            rootName: r.dir.rootName,
          })
        } else if (isAudioFile(item.name)) {
          this.addFile(item.path, item.name, item.size, r.dir.relDir, r.dir.rootName)
          if (this.files.length >= SCAN_MAX_FILES) {
            this.truncated = true
            this.warn(`音频数量超过上限 ${SCAN_MAX_FILES}，仅处理已发现的部分`)
            hitFiles = true
            break
          }
        }
      }
      if (hitFiles) break
    }
    return !this.done
  }
}
