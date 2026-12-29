// 路由模块:后台任务(文件夹批量入库 / 建歌单 / 复制到本地)
// 端点:
//   POST /jobs                — 创建任务 { type, configName, items, playlistId?, playlistName?, targetFolder? }
//   GET  /jobs/active         — 当前进行中的任务(没有则 job=null)
//   GET  /jobs/:id            — 任务进度/结果
//   POST /jobs/:id/cancel     — 请求取消(当前步骤结束后生效)

import { jsonResponse } from '@songloft/plugin-sdk'
import type { Router, HTTPRequest } from '@songloft/plugin-sdk'
import { getConfig } from '../config'
import { parseBody } from './configs'
import {
  startJob,
  getJob,
  getActiveJob,
  cancelJob,
  JobStartError,
  type JobType,
  type StartJobInput,
} from '../services/jobs'
import type { ScanSource } from '../services/folder-scan'

const MAX_ITEMS = 5000
const MAX_TEXT_LEN = 200

function parseItems(raw: unknown): ScanSource[] | string {
  if (!Array.isArray(raw)) return 'items 须为数组'
  if (raw.length === 0) return '请至少选择一个文件或文件夹'
  if (raw.length > MAX_ITEMS) return `单次最多选择 ${MAX_ITEMS} 项`
  const items: ScanSource[] = []
  for (const r of raw) {
    const it = r as Record<string, unknown>
    if (!it || typeof it.path !== 'string' || !it.path.startsWith('/')) return '条目 path 无效'
    if (it.type !== 'directory' && it.type !== 'file') return '条目 type 无效'
    const name = typeof it.name === 'string' && it.name.trim()
      ? it.name.trim()
      : it.path.substring(it.path.lastIndexOf('/') + 1)
    if (!name) return '条目 name 无效'
    items.push({
      path: it.path,
      name,
      type: it.type,
      size: typeof it.size === 'number' && it.size > 0 ? it.size : 0,
    })
  }
  return items
}

function parseStartInput(req: HTTPRequest): StartJobInput | string {
  const data = parseBody(req)
  const type = String(data.type || '') as JobType
  if (type !== 'import' && type !== 'playlist' && type !== 'copy') return 'type 无效'

  const configName = String(data.configName || '').trim()
  if (!configName) return '缺少 configName'

  const items = parseItems(data.items)
  if (typeof items === 'string') return items

  const input: StartJobInput = { type, configName, items }

  if (type === 'playlist') {
    const pid = Number(data.playlistId)
    const pname = String(data.playlistName || '').trim()
    if (pid > 0) {
      input.playlistId = Math.floor(pid)
      input.playlistName = pname.slice(0, MAX_TEXT_LEN)
    } else if (pname) {
      input.playlistName = pname.slice(0, MAX_TEXT_LEN)
    } else {
      return '请指定目标歌单或填写新歌单名称'
    }
  }

  if (type === 'copy') {
    const folder = String(data.targetFolder || '').trim()
    if (folder.length > MAX_TEXT_LEN) return `目标文件夹名不能超过 ${MAX_TEXT_LEN} 个字符`
    if (folder) input.targetFolder = folder
  }

  return input
}

export function mountJobsRoutes(router: Router): void {
  // 创建后台任务(立即返回,进度靠轮询 /jobs/:id)
  router.post('/jobs', async (req) => {
    const parsed = parseStartInput(req)
    if (typeof parsed === 'string') return jsonResponse({ error: parsed }, 400)

    const config = await getConfig(parsed.configName)
    if (!config) return jsonResponse({ error: 'Config not found' }, 404)

    try {
      const job = await startJob(parsed, config)
      return jsonResponse({ job })
    } catch (e) {
      const status = e instanceof JobStartError ? e.status : 500
      return jsonResponse({ error: String((e as Error)?.message || e) }, status)
    }
  })

  // 当前进行中的任务(须在 /jobs/:id 之前注册,否则会被当成 id=active)
  router.get('/jobs/active', async () => {
    return jsonResponse({ job: getActiveJob() })
  })

  router.get('/jobs/:id', async (_req, params) => {
    const job = getJob(String(params?.id || ''))
    if (!job) return jsonResponse({ error: 'Job not found' }, 404)
    return jsonResponse({ job })
  })

  router.post('/jobs/:id/cancel', async (_req, params) => {
    const job = cancelJob(String(params?.id || ''))
    if (!job) return jsonResponse({ error: 'Job not found' }, 404)
    return jsonResponse({ job })
  })
}
