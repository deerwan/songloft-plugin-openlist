// 路由模块:定时任务(定期自动扫描文件夹入库 / 复制到本地)
// 端点:
//   GET    /schedules            — 列出全部定时任务
//   POST   /schedules            — 新建定时任务
//   PUT    /schedules/:id        — 修改(启用/停用、间隔、路径、动作等)
//   DELETE /schedules/:id        — 删除
//   POST   /schedules/:id/run    — 立即执行一次

import { jsonResponse } from '@songloft/plugin-sdk'
import type { Router } from '@songloft/plugin-sdk'
import { parseBody } from './configs'
import { JobStartError } from '../services/jobs'
import {
  listSchedules,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  runScheduleNow,
  kickScheduler,
} from '../services/schedules'

function errorResponse(e: unknown) {
  if (e instanceof JobStartError) {
    return jsonResponse({ error: e.message }, e.status)
  }
  return jsonResponse({ error: String((e as Error)?.message || e) }, 500)
}

function validAction(data: Record<string, unknown>): string | null {
  if (data.action === undefined || data.action === null || data.action === '') return null
  const a = String(data.action)
  if (a !== 'import' && a !== 'playlist' && a !== 'copy') return 'action 仅支持 import、playlist 或 copy'
  return null
}

export function mountSchedulesRoutes(router: Router): void {
  router.get('/schedules', async () => {
    try {
      return jsonResponse({ schedules: await listSchedules() })
    } catch (e) {
      return errorResponse(e)
    }
  })

  router.post('/schedules', async (req) => {
    try {
      const data = parseBody(req)
      const actionError = validAction(data)
      if (actionError) return jsonResponse({ error: actionError }, 400)
      const schedule = await createSchedule({
        name: data.name,
        enabled: data.enabled,
        configName: String(data.configName || ''),
        path: String(data.path || ''),
        action: data.action,
        targetFolder: data.targetFolder,
        playlistName: data.playlistName,
        maxSongs: data.maxSongs !== undefined ? Number(data.maxSongs) : undefined,
        intervalMinutes: data.intervalMinutes !== undefined ? Number(data.intervalMinutes) : undefined,
      })
      kickScheduler()
      return jsonResponse({ schedule })
    } catch (e) {
      return errorResponse(e)
    }
  })

  router.put('/schedules/:id', async (req, params) => {
    try {
      const data = parseBody(req)
      const actionError = validAction(data)
      if (actionError) return jsonResponse({ error: actionError }, 400)
      const schedule = await updateSchedule(String(params?.id || ''), {
        name: data.name,
        enabled: data.enabled,
        configName: data.configName,
        path: data.path,
        action: data.action,
        targetFolder: data.targetFolder,
        playlistName: data.playlistName,
        maxSongs: data.maxSongs !== undefined ? Number(data.maxSongs) : undefined,
        intervalMinutes: data.intervalMinutes !== undefined ? Number(data.intervalMinutes) : undefined,
      })
      kickScheduler()
      return jsonResponse({ schedule })
    } catch (e) {
      return errorResponse(e)
    }
  })

  router.delete('/schedules/:id', async (_req, params) => {
    try {
      const ok = await deleteSchedule(String(params?.id || ''))
      if (!ok) return jsonResponse({ error: 'Schedule not found' }, 404)
      return jsonResponse({ success: true })
    } catch (e) {
      return errorResponse(e)
    }
  })

  router.post('/schedules/:id/run', async (_req, params) => {
    try {
      const schedule = await runScheduleNow(String(params?.id || ''))
      return jsonResponse({ schedule })
    } catch (e) {
      return errorResponse(e)
    }
  })
}
