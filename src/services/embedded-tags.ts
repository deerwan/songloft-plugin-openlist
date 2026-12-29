// 从音频头部字节读取内嵌标签(TITLE / ARTIST / ALBUM),纠正「歌手名当歌名」的问题。
// 支持 MP3 ID3v2、FLAC VORBIS COMMENT、MP4/M4A ©nam/©ART/©alb。
// QuickJS 兼容:不使用 Buffer,仅用 Uint8Array 与 TextDecoder。

export interface EmbeddedTags {
  title: string
  artist: string
  album: string
}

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

function clean(s: string): string {
  return s.replace(/^\uFEFF/, '').replace(/\0+$/, '').trim()
}

function parseId3(b: Uint8Array): EmbeddedTags {
  const out: EmbeddedTags = { title: '', artist: '', album: '' }
  if (b.length < 10) return out
  const major = b[3]
  const end = Math.min(b.length, 10 + synchsafe32(b, 6))
  const map: Record<string, keyof EmbeddedTags> = { TIT2: 'title', TPE1: 'artist', TALB: 'album' }
  let pos = 10
  while (pos + 10 <= end) {
    const id = ascii(b, pos, pos + 4)
    if (!/^[A-Z0-9]{4}$/.test(id)) break
    const size = major >= 4 ? synchsafe32(b, pos + 4) : u32be(b, pos + 4)
    const start = pos + 10
    const stop = Math.min(end, start + size)
    if (size <= 0 || stop <= start) break
    const key = map[id]
    if (key && !out[key] && stop - start >= 2) {
      out[key] = clean(decodeText(b.subarray(start + 1, stop), b[start]))
    }
    pos = stop
  }
  return out
}

function parseFlac(b: Uint8Array): EmbeddedTags {
  const out: EmbeddedTags = { title: '', artist: '', album: '' }
  let pos = 4
  while (pos + 4 <= b.length) {
    const header = b[pos]
    const blockType = header & 0x7f
    const len = u24be(b, pos + 1)
    const start = pos + 4
    const end = Math.min(b.length, start + len)
    if (blockType === 4 && start + 8 <= end) {
      const vendorLen = u32le(b, start)
      let p = start + 4 + vendorLen
      if (p + 4 > end) break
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
        const val = clean(comment.substring(eq + 1))
        if (!val) continue
        if (key === 'TITLE' && !out.title) out.title = val
        else if ((key === 'ARTIST' || key === 'ALBUMARTIST') && !out.artist) out.artist = val
        else if (key === 'ALBUM' && !out.album) out.album = val
      }
      break
    }
    if (header & 0x80) break
    if (len <= 0) break
    pos = end
  }
  return out
}

function parseMp4(b: Uint8Array): EmbeddedTags {
  const out: EmbeddedTags = { title: '', artist: '', album: '' }
  const map: Record<string, keyof EmbeddedTags> = {
    '\u00a9nam': 'title', // ©nam
    '\u00a9ART': 'artist', // ©ART
    '\u00a9alb': 'album', // ©alb
  }
  for (let i = 0; i + 20 < b.length; i++) {
    const fourCC = ascii(b, i, i + 4)
    const key = map[fourCC]
    if (!key || out[key]) continue
    let dataSize = 0
    let payloadStart = 0
    let payloadEnd = 0
    if (ascii(b, i + 8, i + 12) === 'data') {
      dataSize = u32be(b, i + 4)
      payloadStart = i + 20
      payloadEnd = Math.min(b.length, i + 4 + dataSize)
    } else if (ascii(b, i + 4, i + 8) === 'data') {
      dataSize = u32be(b, i)
      payloadStart = i + 16
      payloadEnd = Math.min(b.length, i + 4 + dataSize)
    } else {
      continue
    }
    if (payloadEnd <= payloadStart || dataSize > 1024 * 1024) continue
    out[key] = clean(new TextDecoder('utf-8').decode(b.subarray(payloadStart, payloadEnd)))
  }
  return out
}

/** 从音频头部提取内嵌标签,缺失字段返回空串 */
export function extractEmbeddedTags(bytes: Uint8Array): EmbeddedTags {
  const empty: EmbeddedTags = { title: '', artist: '', album: '' }
  if (!bytes || bytes.length < 12) return empty
  const id3 = ascii(bytes, 0, 3)
  const head = ascii(bytes, 0, 4)
  if (id3 === 'ID3') return parseId3(bytes)
  if (head === 'fLaC') return parseFlac(bytes)
  if (ascii(bytes, 4, 8) === 'ftyp' || head === 'moov') return parseMp4(bytes)
  return empty
}
