// 服务器配置持久化 — 基于 songloft.storage,key = openlist_configs

import type { OpenListConfig } from './types'

const CONFIG_KEY = 'openlist_configs'
const PUBLIC_HOST_KEY = 'openlist_public_host'
const PLAY_MODE_KEY = 'openlist_play_mode'
const PRELOAD_COUNT_KEY = 'openlist_preload_count'

export const DEFAULT_PRELOAD_COUNT = 5
export const MAX_PRELOAD_COUNT = 20

/**
 * 播放方式:
 * - direct(默认): /api/music/url 直接返回实时解析出的 OpenList 直链
 * - stream: 返回插件对外流 /stream/:token(永不过期,每次播放 302 到实时解析的新直链)
 * 两种方式都由 Songloft 直接向 OpenList 拉流,不下载/复制文件。
 */
export type PlayMode = 'direct' | 'stream'

export async function getPlayMode(): Promise<PlayMode> {
  try {
    const val = await songloft.storage.get(PLAY_MODE_KEY)
    if (val === 'stream') return 'stream'
  } catch (err) {
    songloft.log.error(`[OpenList] Failed to load play mode: ${String(err)}`)
  }
  return 'direct'
}

export async function savePlayMode(mode: string): Promise<PlayMode> {
  const normalized: PlayMode = mode === 'stream' ? 'stream' : 'direct'
  await songloft.storage.set(PLAY_MODE_KEY, normalized)
  return normalized
}

export async function getConfigs(): Promise<OpenListConfig[]> {
  try {
    const val = await songloft.storage.get(CONFIG_KEY)
    if (val) {
      const parsed = typeof val === 'string' ? JSON.parse(val) : val
      if (Array.isArray(parsed)) return parsed as OpenListConfig[]
    }
  } catch (err) {
    songloft.log.error(`[OpenList] Failed to load configs: ${String(err)}`)
  }
  return []
}

export async function saveConfigs(configs: OpenListConfig[]): Promise<void> {
  await songloft.storage.set(CONFIG_KEY, JSON.stringify(configs))
}

export async function getConfig(name: string): Promise<OpenListConfig | undefined> {
  const configs = await getConfigs()
  return configs.find(c => c.name === name)
}

// ===== 对外地址(音箱可达的 Songloft 宿主地址) =====
// Docker 部署时宿主自动推导拿不到局域网地址(容器网卡 172.x 被宿主过滤),
// 需要在这里手动指定,如 http://192.168.1.190:58091

export async function getPublicHost(): Promise<string> {
  try {
    const val = await songloft.storage.get(PUBLIC_HOST_KEY)
    if (val) return String(val).trim().replace(/\/+$/, '')
  } catch (err) {
    songloft.log.error(`[OpenList] Failed to load public host: ${String(err)}`)
  }
  return ''
}

export async function savePublicHost(host: string): Promise<void> {
  let normalized = host.trim().replace(/\/+$/, '')
  if (normalized && !/^https?:\/\//i.test(normalized)) normalized = `http://${normalized}`
  await songloft.storage.set(PUBLIC_HOST_KEY, normalized)
}

// ===== 预加载数量 =====
// 播放时将接下来 N 首的封面(压缩后)与直链预热到内存,并让页面预取音频首包。

export async function getPreloadCount(): Promise<number> {
  try {
    const val = await songloft.storage.get(PRELOAD_COUNT_KEY)
    if (val !== null && val !== undefined && val !== '') {
      const n = Number(val)
      if (Number.isFinite(n) && n >= 0) return Math.min(MAX_PRELOAD_COUNT, Math.floor(n))
    }
  } catch (err) {
    songloft.log.error(`[OpenList] Failed to load preload count: ${String(err)}`)
  }
  return DEFAULT_PRELOAD_COUNT
}

export async function savePreloadCount(count: number | string): Promise<number> {
  const n = Number(count)
  const normalized = Number.isFinite(n) ? Math.max(0, Math.min(MAX_PRELOAD_COUNT, Math.floor(n))) : DEFAULT_PRELOAD_COUNT
  await songloft.storage.set(PRELOAD_COUNT_KEY, normalized)
  return normalized
}
