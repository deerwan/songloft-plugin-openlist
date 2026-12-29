// 内嵌歌词解析 — 从音频文件头部字节中提取 USLT / VORBIS LYRICS / MP4 ©lyr
//
// 远程歌曲在 Songloft 里不会走本地文件扫描,宿主无法自动读取音频内嵌歌词;
// 因此插件在 /api/lyric 找不到同名 .lrc 时,用 Range 拉取音频头部并解析内嵌标签,
// 让远程 OpenList 歌曲也能在播放界面显示歌词。QuickJS 兼容:不使用 Buffer。

function u16be(b: Uint8Array, i: number): number {
  return (b[i] << 8) | b[i + 1]
}

function u24be(b: Uint8Array, i: number): number {
  return (b[i] << 16) | (b[i + 1] << 8) | b[i + 2]
}

function u32be(b: Uint8Array, i: number): number {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0
}

function u32le(b: Uint8Array, i: number): number {
  return ((b[i + 3] << 24) | (b[i + 2] << 16) | (b[i + 1] << 8) | b[i]) >>> 0
}

function synchsafe32(b: Uint8Array, i: number): number {
  return ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f)
}

function ascii(b: Uint8Array, start: number, end: number): string {
  let s = ''
  for (let i = start; i < end && i < b.length; i++) s += String.fromCharCode(b[i])
  return s
}

function decodeText(b: Uint8Array, encoding: number): string {
  const dec = new TextDecoder('utf-8')
  if (encoding === 1 || encoding === 2) {
    // UTF-16: encoding 1 带 BOM,encoding 2 为 Big-Endian
    let be = encoding === 2
    let start = 0
    if (encoding === 1 && b.length >= 2) {
      if (b[0] === 0xff && b[1] === 0xfe) { be = false; start = 2 }
      else if (b[0] === 0xfe && b[1] === 0xff) { be = true; start = 2 }
    }
    let out = ''
    for (let i = start; i + 1 < b.length; i += 2) {
      const cp = be ? u16be(b, i) : (b[i] | (b[i + 1] << 8))
      if (cp === 0) continue
      try { out += String.fromCharCode(cp) } catch { /* ignore */ }
    }
    return out
  }
  if (encoding === 0) {
    let s = ''
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i])
    return s
  }
  return dec.decode(b)
}

function id3TerminatorSize(encoding: number): number {
  return (encoding === 1 || encoding === 2) ? 2 : 1
}

function parseId3(b: Uint8Array): string {
  if (b.length < 10 || ascii(b, 0, 3) !== 'ID3') return ''
  const tagSize = synchsafe32(b, 6)
  const end = Math.min(b.length, 10 + tagSize)
  const major = b[3]
  let pos = 10
  while (pos + 10 <= end) {
    const id = ascii(b, pos, pos + 4)
    if (!/^[A-Z0-9]{4}$/.test(id)) break
    const frameSize = major >= 4 ? synchsafe32(b, pos + 4) : u32be(b, pos + 4)
    const frameStart = pos + 10
    const frameEnd = Math.min(end, frameStart + frameSize)
    if (frameSize <= 0 || frameEnd <= frameStart) break
    if (id === 'USLT' && frameEnd - frameStart >= 5) {
      const enc = b[frameStart]
      const textStart = frameStart + 4 // 1 encoding + 3 language
      const termSize = id3TerminatorSize(enc)
      let descEnd = textStart
      while (descEnd + termSize <= frameEnd) {
        if (termSize === 1) { if (b[descEnd] === 0) break }
        else { if (b[descEnd] === 0 && b[descEnd + 1] === 0) break }
        descEnd++
      }
      const lyricStart = Math.min(frameEnd, descEnd + termSize)
      const lyric = decodeText(b.subarray(lyricStart, frameEnd), enc).replace(/^\uFEFF/, '').trim()
      if (lyric) return lyric
    }
    pos = frameEnd
  }
  return ''
}

function parseFlac(b: Uint8Array): string {
  if (b.length < 8 || ascii(b, 0, 4) !== 'fLaC') return ''
  let pos = 4
  while (pos + 4 <= b.length) {
    const header = b[pos]
    const blockType = header & 0x7f
    const len = u24be(b, pos + 1)
    const start = pos + 4
    const end = Math.min(b.length, start + len)
    if (blockType === 4) {
      // VORBIS_COMMENT: vendor_length(4 LE) + vendor + count(4 LE) + comments
      if (start + 8 > end) return ''
      const vendorLen = u32le(b, start)
      let p = start + 4 + vendorLen
      if (p + 4 > end) return ''
      const count = u32le(b, p)
      p += 4
      for (let i = 0; i < count && p + 4 <= end; i++) {
        const clen = u32le(b, p)
        p += 4
        const cend = Math.min(end, p + clen)
        const comment = new TextDecoder('utf-8').decode(b.subarray(p, cend))
        p = cend
        const eq = comment.indexOf('=')
        if (eq < 0) continue
        const key = comment.substring(0, eq).toUpperCase()
        const value = comment.substring(eq + 1).trim()
        if ((key === 'LYRICS' || key === 'UNSYNCEDLYRICS' || key === 'LYRIC') && value) return value
      }
      return ''
    }
    if (header & 0x80) break
    if (len <= 0) break
    pos = end
  }
  return ''
}

function parseMp4(b: Uint8Array): string {
  // 在 moov/udta/meta/ilst 中找 ©lyr (A9 6C 79 72) 及其嵌套 data box
  for (let i = 0; i + 20 < b.length; i++) {
    if (b[i] !== 0xa9 || b[i + 1] !== 0x6c || b[i + 2] !== 0x79 || b[i + 3] !== 0x72) continue
    let dataSize = 0
    let payloadStart = 0
    let payloadEnd = 0
    if (ascii(b, i + 8, i + 12) === 'data') {
      // 标准结构:[size][©lyr][dataSize]['data'][flags][reserved][payload]
      dataSize = u32be(b, i + 4)
      payloadStart = i + 20
      payloadEnd = Math.min(b.length, i + 4 + dataSize)
    } else if (ascii(b, i + 4, i + 8) === 'data') {
      // 兼容无外层 size 的写法
      dataSize = u32be(b, i)
      payloadStart = i + 16
      payloadEnd = Math.min(b.length, i + 4 + dataSize)
    } else {
      continue
    }
    if (payloadEnd <= payloadStart || dataSize > 1024 * 1024) continue
    const lyric = new TextDecoder('utf-8').decode(b.subarray(payloadStart, payloadEnd)).replace(/^\uFEFF/, '').trim()
    if (lyric) return lyric
  }
  return ''
}

/** 从音频头部字节提取内嵌歌词,找不到返回空串 */
export function extractEmbeddedLyric(bytes: Uint8Array): string {
  if (!bytes || bytes.length < 12) return ''
  const id3 = ascii(bytes, 0, 3)
  const head = ascii(bytes, 0, 4)
  if (id3 === 'ID3') return parseId3(bytes)
  if (head === 'fLaC') return parseFlac(bytes)
  // MP4/M4A: ftyp 开头,©lyr 可能在头部 256KB 内
  if (ascii(bytes, 4, 8) === 'ftyp' || ascii(bytes, 0, 4) === 'moov') return parseMp4(bytes)
  return ''
}

/** 判断歌词文本是否像 LRC(带时间标签);内嵌歌词可能就是纯文本 */
export function isLrcLike(text: string): boolean {
  return /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/.test(text)
}
