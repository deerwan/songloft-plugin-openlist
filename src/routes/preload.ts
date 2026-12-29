// 路由模块:预加载控制与状态
// 端点:POST /api/preload  GET /api/preload/status

import { jsonResponse } from '@songloft/plugin-sdk'
import type { Router } from '@songloft/plugin-sdk'
import { parseBody } from './configs'
import { preloadPaths, preloadStats } from '../services/preload'

export function mountPreloadRoutes(router: Router): void {
  router.post('/api/preload', async (req) => {
    const data = parseBody(req)
    const configName = String(data.configName || '')
    const paths = Array.isArray(data.paths) ? data.paths : []
    if (!configName) return jsonResponse({ error: 'configName is required' }, 400)
    if (data.count !== undefined) {
      const n = Number(data.count)
      if (!Number.isInteger(n) || n < 0 || n > 20) {
        return jsonResponse({ error: 'count 须为 0~20 的整数' }, 400)
      }
    }
    try {
      const result = await preloadPaths(configName, paths, data.count === undefined ? undefined : Number(data.count))
      return jsonResponse({ success: true, ...result })
    } catch (e) {
      return jsonResponse({ error: String((e as Error)?.message || e) }, 502)
    }
  })

  router.get('/api/preload/status', async () => jsonResponse(preloadStats()))
}
