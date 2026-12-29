// 定时任务 — 定期自动扫描指定文件夹并入库(可选同时复制到本地)
//
// 设计要点:
// - 定时配置持久化到 storage(key = openlist_schedules),插件重启/空闲驱逐后不丢
// - 后台每 30 秒 tick 一次:到期的启用任务在无活动任务时发起一次普通后台任务(jobs.ts),
//   同一时刻仍只允许一个活动任务(与手动任务共用队列)
// - 任务结束后把结果(成功/失败/入库数/跳过数/错误)回写到定时配置,供前端展示
// - 插件被宿主空闲驱逐会停止定时器:重新加载(onInit)后会立即补跑已到期的任务;
//   需要长期无人值守时在插件菜单里开启「常驻运行」

import { getConfig } from '../config'
import { startJob, getJob, getActiveJob, JobStartError, type JobView } from './jobs'

export type ScheduleAction = 'import' | 'copy'

export interface Schedule {
  id: string
  name: string
  enabled: boolean
  configName: string
  /** 远端文件夹路径,如 /music/周杰伦 */
  path: string
  /** 文件夹名(用于任务展示与默认目标文件夹) */
  dirName: string
  /** import=仅入库(在线播放,不复制文件);copy=入库并复制到本地 */
  action: ScheduleAction
  /** copy 时的本地目标文件夹(位于本地音乐目录下) */
  targetFolder: string
  /** 定时间隔(分钟) */
  intervalMinutes: number
  createdAt: number
  updatedAt: number
  lastRunAt: number
  lastStatus: string
  lastMessage: string
  lastError: string
  lastDone: number
  lastSkipped: number
  lastFailed: number
  lastJobId: string
}

export interface ScheduleView extends Schedule {
  /** 下次计划执行时间(毫秒时间戳;已停用为 0) */
  nextRunAt: number
  /** 当前是否有该定时任务发起的活动任务 */
  running: boolean
}

export interface ScheduleInput {
  name?: string
  enabled?: boolean
  configName: string
  path: string
  action?: string
  targetFolder?: string
  intervalMinutes?: number
}

const SCHEDULES_KEY = 'openlist_schedules'
const TICK_INTERVAL_MS = 30000
const MIN_INTERVAL_MINUTES = 1
const MAX_INTERVAL_MINUTES = 43200
const DEFAULT_INTERVAL_MINUTES = 60
const MAX_SCHEDULES = 50

/** 正在运行的定时任务:scheduleId -> jobId */
const pending = new Map<string, string>()
let timer: ReturnType<typeof setInterval> | null = null
let seq = 0

function errMsg(e: unknown): string {
  return String((e as Error)?.message || e)
}

function newScheduleId(): string {
  seq++
  return `s${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 5)}`
}

/** 路径清洗:统一以 / 开头,去掉多余斜杠和末尾斜杠(根目录保留 /) */
function normalizePath(raw: string): string {
  let p = String(raw || '').trim()
  if (!p) return ''
  if (!p.startsWith('/')) p = '/' + p
  p = p.replace(/\/{2,}/g, '/')
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p
}

function dirNameOf(path: string, fallback: string): string {
  const segs = path.split('/').filter(Boolean)
  return segs.length ? segs[segs.length - 1] : fallback
}

function clampInterval(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_INTERVAL_MINUTES
  return Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_INTERVAL_MINUTES, Math.round(n)))
}

/** 复制路径模板清洗(与 jobs.ts 的 safeSegment 保持一致) */
function safeSegment(raw: string): string {
  let s = String(raw || '').trim()
  s = s.replace(/[{}]/g, '_').replace(/[\\/]/g, '_').replace(/\.{2,}/g, '_')
  if (!s || /^\.+$/.test(s)) return '未命名'
  return s
}

async function loadRaw(): Promise<Schedule[]> {
  try {
    const val = await songloft.storage.get(SCHEDULES_KEY)
    if (val) {
      const parsed = typeof val === 'string' ? JSON.parse(val) : val
      if (Array.isArray(parsed)) return parsed as Schedule[]
    }
  } catch (e) {
    songloft.log.warn(`[OpenList] load schedules failed: ${errMsg(e)}`)
  }
  return []
}

async function saveRaw(list: Schedule[]): Promise<void> {
  await songloft.storage.set(SCHEDULES_KEY, JSON.stringify(list))
}

function toView(s: Schedule, now: number): ScheduleView {
  const running = pending.has(s.id) || s.lastStatus === 'running'
  const nextRunAt = s.enabled ? (s.lastRunAt ? s.lastRunAt + s.intervalMinutes * 60000 : now) : 0
  return { ...s, nextRunAt, running }
}

export async function listSchedules(): Promise<ScheduleView[]> {
  const now = Date.now()
  const list = await loadRaw()
  return list.map(s => toView(s, now))
}

function normalizeInput(input: ScheduleInput, base?: Schedule): Schedule {
  const now = Date.now()
  const path = normalizePath(input.path !== undefined ? input.path : (base?.path || ''))
  if (!path) throw new JobStartError('请填写远端文件夹路径', 400)
  const configName = String(input.configName !== undefined ? input.configName : (base?.configName || '')).trim()
  if (!configName) throw new JobStartError('请选择服务器', 400)
  const action: ScheduleAction = (input.action !== undefined ? input.action : base?.action) === 'copy' ? 'copy' : 'import'
  const dirName = dirNameOf(path, configName)
  const intervalMinutes = clampInterval(input.intervalMinutes !== undefined ? Number(input.intervalMinutes) : (base?.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES))
  const targetFolder = action === 'copy'
    ? safeSegment(input.targetFolder || base?.targetFolder || dirName)
    : ''
  const name = String(input.name !== undefined ? input.name : (base?.name || '')).trim() || dirName
  const enabled = input.enabled !== undefined ? !!input.enabled : (base ? base.enabled : true)
  return {
    id: base?.id || newScheduleId(),
    name,
    enabled,
    configName,
    path,
    dirName,
    action,
    targetFolder,
    intervalMinutes,
    createdAt: base?.createdAt || now,
    updatedAt: now,
    lastRunAt: base?.lastRunAt || 0,
    lastStatus: base?.lastStatus || '',
    lastMessage: base?.lastMessage || '',
    lastError: base?.lastError || '',
    lastDone: base?.lastDone || 0,
    lastSkipped: base?.lastSkipped || 0,
    lastFailed: base?.lastFailed || 0,
    lastJobId: base?.lastJobId || '',
  }
}

export async function createSchedule(input: ScheduleInput): Promise<ScheduleView> {
  const list = await loadRaw()
  if (list.length >= MAX_SCHEDULES) throw new JobStartError(`定时任务数量已达上限 ${MAX_SCHEDULES}`, 400)
  const config = await getConfig(String(input.configName || '').trim())
  if (!config) throw new JobStartError('Config not found', 404)
  const s = normalizeInput(input)
  // 创建后立即到期,由下一次 tick 或主动 kick 触发首次执行
  list.push(s)
  await saveRaw(list)
  songloft.log.info(`[OpenList] schedule ${s.id} created: ${s.configName}${s.path} action=${s.action} every ${s.intervalMinutes}m`)
  return toView(s, Date.now())
}

export async function updateSchedule(id: string, patch: Partial<ScheduleInput>): Promise<ScheduleView> {
  const list = await loadRaw()
  const idx = list.findIndex(s => s.id === id)
  if (idx < 0) throw new JobStartError('Schedule not found', 404)
  if (patch.configName !== undefined) {
    const config = await getConfig(String(patch.configName || '').trim())
    if (!config) throw new JobStartError('Config not found', 404)
  }
  const updated = normalizeInput({ ...list[idx], ...patch, configName: patch.configName ?? list[idx].configName, path: patch.path ?? list[idx].path } as ScheduleInput, list[idx])
  list[idx] = updated
  await saveRaw(list)
  return toView(updated, Date.now())
}

export async function deleteSchedule(id: string): Promise<boolean> {
  const list = await loadRaw()
  const next = list.filter(s => s.id !== id)
  if (next.length === list.length) return false
  pending.delete(id)
  await saveRaw(next)
  return true
}

/** 回写任务结果到定时配置 */
async function recordResult(scheduleId: string, job: JobView | null): Promise<void> {
  const list = await loadRaw()
  const idx = list.findIndex(s => s.id === scheduleId)
  if (idx < 0) return
  const s = list[idx]
  if (!job) {
    s.lastStatus = 'failed'
    s.lastError = '任务记录已过期，未取得执行结果'
  } else {
    s.lastStatus = job.status
    s.lastDone = job.done
    s.lastSkipped = job.skipped
    s.lastFailed = job.failed
    s.lastMessage = job.message || ''
    s.lastError = job.error || ''
  }
  s.updatedAt = Date.now()
  list[idx] = s
  await saveRaw(list)
}

/** 发起一次定时任务(内部:校验配置存在后启动后台任务并记账) */
async function launch(s: Schedule, now: number): Promise<JobView> {
  const config = await getConfig(s.configName)
  if (!config) throw new JobStartError(`Config not found: ${s.configName}`, 404)
  const job = await startJob({
    type: s.action === 'copy' ? 'copy' : 'import',
    configName: s.configName,
    items: [{ path: s.path, name: s.dirName, type: 'directory' }],
    targetFolder: s.action === 'copy' ? s.targetFolder : undefined,
  }, config)
  pending.set(s.id, job.id)
  const list = await loadRaw()
  const idx = list.findIndex(x => x.id === s.id)
  if (idx >= 0) {
    list[idx] = {
      ...list[idx],
      lastRunAt: now,
      lastStatus: 'running',
      lastJobId: job.id,
      lastError: '',
      updatedAt: now,
    }
    await saveRaw(list)
  }
  songloft.log.info(`[OpenList] schedule ${s.id} launched job ${job.id} (${s.action})`)
  return job
}

/** 立即执行指定定时任务(手动触发,不受启用状态与间隔限制) */
export async function runScheduleNow(id: string): Promise<ScheduleView> {
  const list = await loadRaw()
  const s = list.find(x => x.id === id)
  if (!s) throw new JobStartError('Schedule not found', 404)
  await launch(s, Date.now())
  const latest = await loadRaw()
  const after = latest.find(x => x.id === id) || s
  return toView(after, Date.now())
}

/**
 * 调度器 tick:
 * 1. 回收已结束的 pending 任务结果
 * 2. 若当前无活动任务,找出到期的启用任务并发起(每 tick 最多发起一个)
 */
export async function tickSchedules(now = Date.now()): Promise<void> {
  // 1) 回收结果
  for (const [scheduleId, jobId] of Array.from(pending.entries())) {
    const job = getJob(jobId)
    if (job && job.status !== 'done' && job.status !== 'failed' && job.status !== 'cancelled') continue
    pending.delete(scheduleId)
    await recordResult(scheduleId, job)
  }

  // 2) 有活动任务(手动或定时)时本轮不发起新任务
  if (getActiveJob()) return

  const list = await loadRaw()
  for (const s of list) {
    if (!s.enabled) continue
    if (pending.has(s.id)) continue
    const intervalMs = s.intervalMinutes * 60000
    if (s.lastRunAt && now - s.lastRunAt < intervalMs) continue
    try {
      await launch(s, now)
    } catch (e) {
      // 例如配置被删除/宿主不支持:记录失败原因,等下个周期再试
      const idx = list.findIndex(x => x.id === s.id)
      if (idx >= 0) {
        list[idx] = {
          ...list[idx],
          lastRunAt: now,
          lastStatus: 'failed',
          lastError: errMsg(e),
          updatedAt: now,
        }
        await saveRaw(list)
      }
      songloft.log.warn(`[OpenList] schedule ${s.id} launch failed: ${errMsg(e)}`)
    }
    break
  }
}

/** 插件启动时恢复:上次未结束的 running 状态因重启已中断,标记为失败 */
export async function recoverSchedules(): Promise<void> {
  try {
    const list = await loadRaw()
    let changed = false
    for (let i = 0; i < list.length; i++) {
      if (list[i].lastStatus === 'running') {
        list[i] = {
          ...list[i],
          lastStatus: 'failed',
          lastError: '插件已重启，定时任务中断，将在下个周期重新执行',
          updatedAt: Date.now(),
        }
        changed = true
      }
    }
    if (changed) await saveRaw(list)
  } catch (e) {
    songloft.log.warn(`[OpenList] recoverSchedules failed: ${errMsg(e)}`)
  }
}

/** 启动调度器(插件 onInit 调用):立即 tick 一次补跑到期任务,之后每 30 秒检查 */
export function startScheduler(): void {
  stopScheduler()
  timer = setInterval(() => {
    void tickSchedules().catch(e => songloft.log.warn(`[OpenList] scheduler tick failed: ${errMsg(e)}`))
  }, TICK_INTERVAL_MS)
  void tickSchedules().catch(e => songloft.log.warn(`[OpenList] scheduler initial tick failed: ${errMsg(e)}`))
}

export function stopScheduler(): void {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
}

/** 供路由在创建/修改/删除定时任务后主动触发一次检查(不用等 30 秒) */
export function kickScheduler(): void {
  void tickSchedules().catch(e => songloft.log.warn(`[OpenList] scheduler kick failed: ${errMsg(e)}`))
}
