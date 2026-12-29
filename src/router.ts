// 路由注册表 — 只负责挂载各路由模块,不含具体业务逻辑
//
// 新增端点时:在 routes/ 下新建或扩展模块,然后在此挂载一行即可。

import { createRouter } from '@songloft/plugin-sdk'
import { mountConfigsRoutes } from './routes/configs'
import { mountBrowserRoutes } from './routes/browser'
import { mountSearchRoutes } from './routes/search'
import { mountPlaybackRoutes } from './routes/playback'
import { mountProxyRoutes } from './routes/proxy'
import { mountJobsRoutes } from './routes/jobs'
import { mountSchedulesRoutes } from './routes/schedules'
import { mountPreloadRoutes } from './routes/preload'

const router = createRouter()

mountConfigsRoutes(router)   // /lists、/lists/:id、/test、/settings
mountBrowserRoutes(router)   // /lists/:id/items
mountSearchRoutes(router)    // /api/search
mountPlaybackRoutes(router)  // /api/music/url
mountProxyRoutes(router)     // /api/cover、/api/lyric
mountJobsRoutes(router)      // /jobs、/jobs/:id、/jobs/:id/cancel
mountSchedulesRoutes(router) // /schedules、/schedules/:id、/schedules/:id/run
mountPreloadRoutes(router)   // /api/preload、/api/preload/status

export default router
