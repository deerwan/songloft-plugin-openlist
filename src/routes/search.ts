// 路由模块:全局搜索(主程序标准音源接口)
// 端点:POST /api/search
//
// 与 WebDAV 插件不同,OpenList 提供 fs/search 服务端索引搜索,
// 因此这里聚合所有已配置服务器的搜索结果(真实搜索)。

import { createSearchHandler, jsonResponse } from '@songloft/plugin-sdk'
import type { Router, SearchResultItem } from '@songloft/plugin-sdk'
import { getConfigs, getConfig } from '../config'
import { searchFiles, walkSearchFiles } from '../services/openlist-client'
import { buildPublicStreamUrl } from '../services/stream'
import { isAudioFile, stripExtension } from '../types'
import type { OpenListConfig, OpenListFileItem } from '../types'
import { parseBody } from './configs'
import { parseFilename } from '../services/jobs'

const MAX_RESULTS_PER_SERVER = 50
const LIBRARY_CACHE_TTL_MS = 30 * 1000
const LIBRARY_MAX_FETCH = 5000

interface LibrarySearchItem {
  title: string
  artist: string
  configName: string
  path: string
}

let libraryCache: { items: LibrarySearchItem[]; ts: number } | null = null

/** 读取已入库的 OpenList 远程歌曲(30s 缓存),用于全局搜索快速命中已拉取的曲库 */
async function getLibraryItems(): Promise<LibrarySearchItem[]> {
  if (libraryCache && Date.now() - libraryCache.ts < LIBRARY_CACHE_TTL_MS) return libraryCache.items
  const out: LibrarySearchItem[] = []
  try {
    const listFn = songloft.songs?.list
    if (typeof listFn !== 'function') return out
    let offset = 0
    const pageSize = 500
    while (offset < LIBRARY_MAX_FETCH) {
      const page = await listFn({ limit: pageSize, offset })
      const arr = Array.isArray(page) ? page : []
      for (const s of arr) {
        if (!s || s.type !== 'remote' || s.plugin_entry_path !== 'openlist' || !s.source_data) continue
        try {
          const data = typeof s.source_data === 'string' ? JSON.parse(s.source_data) : s.source_data
          if (data && typeof data.configName === 'string' && typeof data.path === 'string') {
            out.push({ title: s.title || '', artist: s.artist || '', configName: data.configName, path: data.path })
          }
        } catch { /* 跳过损坏的 source_data */ }
      }
      if (arr.length < pageSize) break
      offset += arr.length
    }
  } catch { /* 读取曲库失败时退回 OpenList 搜索 */ }
  libraryCache = { items: out, ts: Date.now() }
  return out
}

function dirNameOf(path: string): string {
  const parent = (path || '').substring(0, path.lastIndexOf('/'))
  return parent.substring(parent.lastIndexOf('/') + 1)
}

/**
 * 单服务器搜歌:优先 fs/search 服务端索引;失败或未命中音频时兜底走
 * fs/list 递归遍历。OpenList 服务端默认不启用搜索索引("none"),
 * 此时 fs/search 报错,兜底保证未建索引的服务器也能搜到歌。
 */
async function searchAudioFiles(
  config: OpenListConfig,
  keyword: string,
  page: number,
  perServer: number,
): Promise<OpenListFileItem[]> {
  let items: OpenListFileItem[] = []
  try {
    items = await searchFiles(config, keyword, page, perServer)
  } catch (e) {
    songloft.log.warn(`[OpenList] fs/search unavailable on ${config.name} (${String((e as Error)?.message || e)}), fallback to walk search`)
  }
  if (!items.some(i => !i.isDir && isAudioFile(i.name))) {
    try {
      const walked = await walkSearchFiles(config, keyword)
      if (walked.length > 0) items = walked
    } catch (e) {
      songloft.log.warn(`[OpenList] walk search failed on ${config.name}: ${String((e as Error)?.message || e)}`)
    }
  }
  return items
}

export function mountSearchRoutes(router: Router): void {
  router.post('/api/search', createSearchHandler({
    search: async (keyword, page, pageSize) => {
      const configs = await getConfigs()
      if (configs.length === 0) return []

      const perServer = Math.min(pageSize || MAX_RESULTS_PER_SERVER, MAX_RESULTS_PER_SERVER)
      const kw = String(keyword || '').trim().toLowerCase()
      const results: SearchResultItem[] = []
      const seen = new Set<string>()

      // 1. 已拉取入库的 OpenList 远程歌曲:内存过滤,毫秒级返回
      if (kw) {
        for (const it of await getLibraryItems()) {
          if (!configs.some(c => c.name === it.configName)) continue
          if (!(it.title.toLowerCase().includes(kw) || it.artist.toLowerCase().includes(kw))) continue
          const key = `${it.configName}|${it.path}`
          if (seen.has(key)) continue
          seen.add(key)
          results.push({
            title: it.title,
            artist: it.artist || it.configName,
            duration: 0,
            source_data: { configName: it.configName, path: it.path },
          })
          if (results.length >= perServer) break
        }
      }
      // 已入库曲库命中即可直接返回(毫秒级);仅当曲库无结果时才去 OpenList 搜索未入库文件
      if (results.length > 0) return results

      // 2. 再查 OpenList 服务端索引/有界遍历(未入库文件)
      const settled = await Promise.allSettled(
        configs.map(config => searchAudioFiles(config, keyword, page || 1, perServer).then(items => ({ config, items })))
      )

      for (let i = 0; i < settled.length; i++) {
        const r = settled[i]
        if (r.status === 'rejected') {
          songloft.log.warn(`[OpenList] search failed on ${configs[i].name}: ${String((r.reason as Error)?.message || r.reason)}`)
          continue
        }
        const { config, items } = r.value
        for (const item of items) {
          if (item.isDir || !isAudioFile(item.name)) continue
          const key = `${config.name}|${item.path}`
          if (seen.has(key)) continue
          seen.add(key)
          const meta = parseFilename(stripExtension(item.name), dirNameOf(item.path))
          results.push({
            title: meta.title,
            artist: meta.artist || config.name, // 无歌手信息时用服务器名作来源标识
            duration: 0,
            source_data: { configName: config.name, path: item.path },
          })
          if (results.length >= perServer) return results
        }
      }
      return results
    },
  }))

  // POST /api/search/topone — 搜索并返回单首可播候选(双轨制)
  // 供 MIoT 等插件在本地索引找不到歌曲时调用。结果同时携带:
  // - url:本插件自实现的 /stream/:token 稳定直链(访问时才实时解析 302,永不过期),
  //   MIoT 开 external_search_no_import 时据此「不入库直推」;推导不出音箱可达地址时置空。
  // - source_data:解析型兜底。未开 no_import 时入库,播放由宿主回调 /api/music/url 实时解析。
  router.post('/api/search/topone', async (req) => {
    const body = parseBody(req)
    const keyword = String(body.keyword || '').trim()
    const hint: { title?: string; artist?: string; duration?: number } | undefined = body.hint

    if (!keyword) return jsonResponse({ code: 400, msg: '缺少 keyword', data: null }, 400)

    const configs = await getConfigs()
    const notFound = {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 404, msg: 'song not found', data: null }),
    }
    if (configs.length === 0) return notFound

    // 跨所有 OpenList 服务器并行搜索(优先已入库曲库 + 服务端索引,兜底有界目录遍历)
    interface Candidate { score: number; title: string; artist: string; configName: string; path: string }
    const allCandidates: Candidate[] = []
    const lowCandidates: Candidate[] = []
    const hintTitle = (hint?.title || '').toLowerCase()
    const hintArtist = (hint?.artist || '').toLowerCase()
    const kwLower = keyword.toLowerCase()

    // 1. 已拉取入库的 OpenList 曲库:毫秒级命中,避免大目录树遍历超时
    for (const it of await getLibraryItems()) {
      if (!configs.some(c => c.name === it.configName)) continue
      const title = it.title.toLowerCase()
      const artist = it.artist.toLowerCase()
      if (!(title.includes(kwLower) || artist.includes(kwLower))) continue
      let score = 0
      if (hint) {
        if (hintTitle) {
          if (title === hintTitle) score += 0.5
          else if (title.includes(hintTitle) || hintTitle.includes(title)) score += 0.3
        }
        if (hintArtist) {
          if (artist === hintArtist) score += 0.3
          else if (artist && (artist.includes(hintArtist) || hintArtist.includes(artist))) score += 0.15
        }
      } else {
        score = 1
      }
      const c: Candidate = { score, title: it.title, artist: it.artist, configName: it.configName, path: it.path }
      if (score < 0.4) lowCandidates.push(c)
      else allCandidates.push(c)
    }

    // 曲库没有强匹配时才去 OpenList 搜索(索引搜索快;遍历兜底有 5s 时间预算)
    const searchResults: { configName: string; items: OpenListFileItem[] }[] = []
    if (allCandidates.length === 0) {
      const settled = await Promise.allSettled(
        configs.map(async (config) => {
          try {
            const items = await searchAudioFiles(config, keyword, 1, 20)
            return { configName: config.name, items }
          } catch (e) {
            songloft.log.warn(`[OpenList] topone search failed on ${config.name}: ${String((e as Error)?.message || e)}`)
            return null
          }
        }),
      )
      for (const r of settled) {
        if (r.status === 'fulfilled' && r.value) searchResults.push(r.value)
      }
    }
    for (const result of searchResults) {
      const { configName, items } = result
      for (const item of items) {
        if (item.isDir || !isAudioFile(item.name)) continue
        const meta = parseFilename(stripExtension(item.name), dirNameOf(item.path))
        if (!meta.title) continue

        // 评分逻辑:hint 的 title/artist 匹配度(大小写不敏感)
        let score = 0
        const title = meta.title.toLowerCase()
        const artist = meta.artist.toLowerCase()
        if (hint) {
          if (hintTitle) {
            if (title === hintTitle) score += 0.5
            else if (title.includes(hintTitle) || hintTitle.includes(title)) score += 0.3
          }
          if (hintArtist) {
            if (artist === hintArtist) score += 0.3
            else if (artist && (artist.includes(hintArtist) || hintArtist.includes(artist))) score += 0.15
          }
        } else {
          // 无 hint 时给基础分,保证能返回
          score = 1
        }

        if (score < 0.4) {
          // 低分候选仅作回退保留:hint 全部未命中时,关键词命中的歌仍优于直接 404
          lowCandidates.push({ score, title: meta.title, artist: meta.artist, configName, path: item.path })
          continue
        }
        allCandidates.push({ score, title: meta.title, artist: meta.artist, configName, path: item.path })
      }
    }

    // hint 全部未达线时回退关键词命中的低分候选(服务端已按关键词过滤)
    if (allCandidates.length === 0 && lowCandidates.length > 0) {
      songloft.log.info(`[OpenList] topone no strong hint match, fallback to ${lowCandidates.length} keyword candidate(s)`)
      allCandidates.push(...lowCandidates)
    }

    if (allCandidates.length === 0) return notFound

    // 按评分降序,返回第一个配置仍然存在的候选。
    // url 指向本插件 /stream/:token(每次访问实时解析,非快照),入库持久化也安全。
    allCandidates.sort((a, b) => b.score - a.score)
    for (const c of allCandidates) {
      const config = await getConfig(c.configName)
      if (!config) continue
      const lyricRemoteUrl = `/api/v1/jsplugin/openlist/api/lyric?configName=${encodeURIComponent(c.configName)}&path=${encodeURIComponent(c.path)}`
      const directUrl = await buildPublicStreamUrl({ configName: c.configName, path: c.path })
      songloft.log.info(`[OpenList] topone hit: "${c.title}" url=${directUrl || '(empty → 回退入库)'}`)
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 0,
          msg: 'success',
          data: {
            title: c.title,
            artist: c.artist,
            album: '',
            duration: 0,
            url: directUrl,
            plugin_entry_path: 'openlist',
            source_data: { configName: c.configName, path: c.path },
            dedup_key: `openlist_${c.configName}_${c.path}`,
            lyric_source: 'url',
            lyric_remote_url: lyricRemoteUrl,
          },
        }),
      }
    }

    return notFound
  })
}
