// 路由模块:服务器配置管理(CRUD + 测试连接)
// 端点:GET/POST /lists, DELETE /lists/:id, POST /test, GET/POST /settings

import { jsonResponse } from '@songloft/plugin-sdk'
import type { Router, HTTPRequest } from '@songloft/plugin-sdk'
import {
  getConfigs, saveConfigs, getConfig, getPublicHost, savePublicHost,
  getPlayMode, savePlayMode, getPreloadCount, savePreloadCount,
} from '../config'
import { testConnection, clearToken } from '../services/openlist-client'
import { clearStreamUrlCache } from '../services/stream'
import { clearCoverCaches } from '../services/cover-store'
import type { OpenListConfig } from '../types'

export function parseBody(req: HTTPRequest): Record<string, any> {
  if (!req.body) return {}
  try {
    // 宿主传入的是 UTF-8 字节流,必须按 UTF-8 解码(逐字节 fromCharCode 会把中文变成乱码)
    const str = typeof req.body === 'string'
      ? req.body
      : new TextDecoder('utf-8').decode(req.body as Uint8Array)
    return JSON.parse(str)
  } catch {
    return {}
  }
}

export function mountConfigsRoutes(router: Router): void {
  // 列出所有已配置的服务器
  router.get('/lists', async () => {
    const configs = await getConfigs()
    return jsonResponse(configs.map(c => ({
      id: c.name,
      name: c.name,
      url: c.url,
    })))
  })

  // 添加/更新服务器配置
  router.post('/lists', async (req) => {
    const data = parseBody(req)
    if (!data.name || !data.url) {
      return jsonResponse({ error: 'name and url are required' }, 400)
    }
    const config: OpenListConfig = {
      name: String(data.name).trim(),
      url: String(data.url).trim().replace(/\/+$/, ''),
      username: data.username ? String(data.username) : '',
      password: data.password ? String(data.password) : '',
    }
    const configs = await getConfigs()
    const idx = configs.findIndex(c => c.name === config.name)
    if (idx >= 0) configs[idx] = config
    else configs.push(config)
    await saveConfigs(configs)
    clearToken(config.name) // 凭证变更,清掉旧 token
    clearStreamUrlCache(config.name)
    clearCoverCaches(config.name)
    return jsonResponse({ success: true })
  })

  // 局部更新已有服务器(主要用于修改密码/用户名/地址,不改动已入库歌曲引用的配置名称)
  // password 留空或不传表示保持原密码不变;传 "" 清空密码需显式传 clearPassword: true
  router.put('/lists/:id', async (req, params) => {
    const name = String(params?.id || '')
    const configs = await getConfigs()
    const idx = configs.findIndex(c => c.name === name)
    if (idx < 0) return jsonResponse({ error: 'Config not found' }, 404)
    const data = parseBody(req)
    const current = configs[idx]
    const next: OpenListConfig = {
      name: current.name,
      url: data.url !== undefined ? String(data.url).trim().replace(/\/+$/, '') : current.url,
      username: data.username !== undefined ? String(data.username).trim() : (current.username || ''),
      password: data.password !== undefined && data.password !== ''
        ? String(data.password)
        : (data.clearPassword ? '' : (current.password || '')),
    }
    if (!next.url) return jsonResponse({ error: 'url is required' }, 400)
    configs[idx] = next
    await saveConfigs(configs)
    clearToken(name) // 凭证变更,清掉旧 token
    clearStreamUrlCache(name)
    clearCoverCaches(name)
    return jsonResponse({ success: true, name: next.name, url: next.url, username: next.username })
  })

  // 删除配置
  router.delete('/lists/:id', async (_req, params) => {
    const configs = await getConfigs()
    await saveConfigs(configs.filter(c => c.name !== params.id))
    clearToken(params.id)
    clearStreamUrlCache(params.id)
    clearCoverCaches(params.id)
    return jsonResponse({ success: true })
  })

  // 测试连接(登录 + 列根目录)
  router.post('/test', async (req) => {
    const data = parseBody(req)
    if (!data.url) {
      return jsonResponse({ success: false, error: 'url is required' }, 400)
    }
    const config: OpenListConfig = {
      name: String(data.name || 'Test'),
      url: String(data.url).trim().replace(/\/+$/, ''),
      username: data.username ? String(data.username) : '',
      password: data.password ? String(data.password) : '',
    }
    try {
      const count = await testConnection(config)
      return jsonResponse({ success: true, count })
    } catch (e) {
      return jsonResponse({ success: false, error: String((e as Error)?.message || e) })
    }
  })

  // 读取单个配置(前端调试用,不暴露密码)
  router.get('/lists/:id/config', async (_req, params) => {
    const config = await getConfig(params.id)
    if (!config) return jsonResponse({ error: 'Config not found' }, 404)
    return jsonResponse({ name: config.name, url: config.url, username: config.username || '' })
  })

  // 读取全局设置(对外地址 / 播放方式 / 预加载数量)
  router.get('/settings', async () => {
    const publicHost = await getPublicHost()
    const playMode = await getPlayMode()
    const preloadCount = await getPreloadCount()
    return jsonResponse({ publicHost, playMode, preloadCount })
  })

  // 保存全局设置(对外地址 / 播放方式 / 预加载数量)
  router.post('/settings', async (req) => {
    const data = parseBody(req)
    if (data.playMode !== undefined && data.playMode !== 'direct' && data.playMode !== 'stream') {
      return jsonResponse({ error: 'playMode 仅支持 direct 或 stream' }, 400)
    }
    if (data.preloadCount !== undefined) {
      const n = Number(data.preloadCount)
      if (!Number.isInteger(n) || n < 0 || n > 20) {
        return jsonResponse({ error: 'preloadCount 须为 0~20 的整数' }, 400)
      }
    }
    if (data.publicHost !== undefined) {
      const publicHost = String(data.publicHost || '')
      if (publicHost && !/^https?:\/\//i.test(publicHost.trim())) {
        return jsonResponse({ error: 'publicHost 须以 http:// 或 https:// 开头' }, 400)
      }
      await savePublicHost(publicHost)
    }
    if (data.playMode !== undefined) {
      await savePlayMode(String(data.playMode))
    }
    if (data.preloadCount !== undefined) {
      await savePreloadCount(Number(data.preloadCount))
    }
    return jsonResponse({
      success: true,
      publicHost: await getPublicHost(),
      playMode: await getPlayMode(),
      preloadCount: await getPreloadCount(),
    })
  })
}
