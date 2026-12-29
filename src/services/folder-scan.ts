// 递归扫描远程目录 — 收集所选文件夹/文件下的全部音频文件
//
// 设计为可逐步推进的扫描器(FolderScanner.step): 每次 step 只列一个目录,
// 由任务运行器在步骤之间让出事件循环,便于汇报进度、响应取消。
// 仅依赖 openlist-client.listFiles,不访问宿主 API。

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
/** 扫描时单个目录最多翻页数(每页 1000,足以覆盖超大目录) */
const LIST_MAX_PAGES = 100
/** 最多保留的告警条数(其余只计数) */
const MAX_WARNINGS = 20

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

  private queue: DirTask[] = []
  private qi = 0
  private seenDirs = new Set<string>()
  private seenFiles = new Set<string>()
  private finished = false

  constructor(private config: OpenListConfig, sources: ScanSource[]) {
    for (const s of sources) {
      if (s.type === 'file') {
        if (isAudioFile(s.name)) this.addFile(s.path, s.name, s.size || 0, '', '')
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

  private addFile(path: string, name: string, size: number, relDir: string, rootName: string): void {
    if (isJunkAudio(name)) return
    if (this.seenFiles.has(path)) return
    this.seenFiles.add(path)
    this.files.push({ path, name, size, relDir, rootName })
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
   * 处理一个目录(一次 fs/list)。返回是否还有后续步骤。
   * 单个目录读取失败只记告警,不中断整体扫描。
   */
  async step(): Promise<boolean> {
    if (this.done) return false
    if (this.hitLimit()) {
      this.finished = true
      return false
    }

    const dir = this.queue[this.qi++]
    this.dirs++
    let items
    try {
      items = await listFiles(this.config, dir.path, LIST_MAX_PAGES)
    } catch (e) {
      this.warn(`无法读取目录 ${dir.path}: ${String((e as Error)?.message || e)}`)
      return !this.done
    }

    this.entries += items.length
    for (const item of items) {
      if (item.isDir) {
        if (this.seenDirs.has(item.path)) continue
        this.seenDirs.add(item.path)
        this.queue.push({
          path: item.path,
          relDir: joinRel(dir.relDir, item.name),
          rootName: dir.rootName,
        })
      } else if (isAudioFile(item.name)) {
        this.addFile(item.path, item.name, item.size, dir.relDir, dir.rootName)
        if (this.files.length >= SCAN_MAX_FILES) {
          this.truncated = true
          this.warn(`音频数量超过上限 ${SCAN_MAX_FILES}，仅处理已发现的部分`)
          break
        }
      }
    }
    return !this.done
  }
}
