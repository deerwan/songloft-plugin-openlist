// 从音频头部提取时长(秒),写入歌曲 duration,避免宿主再为远程歌曲后台探测。
// 支持 FLAC(STREAMINFO)与 MP3(Xing/Info 头或 CBR 估算);其余格式返回 0。

export function extractAudioDuration(bytes: Uint8Array, fileSize = 0): number {
  if (!bytes || bytes.length < 16) return 0
  const head4 = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  if (head4 === 'fLaC') return flacDuration(bytes)
  if (head4.substring(0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    return mp3Duration(bytes, fileSize)
  }
  return 0
}

function flacDuration(b: Uint8Array): number {
  if (b.length < 26) return 0
  // 第一个 metadata block 必须是 STREAMINFO(type 0, length 34)
  const blockType = b[4] & 0x7f
  const blockLen = (b[5] << 16) | (b[6] << 8) | b[7]
  if (blockType !== 0 || blockLen < 34) return 0
  const sampleRate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4)
  if (!sampleRate) return 0
  const totalSamples = ((b[21] & 0x0f) * 4294967296) + ((b[22] << 24) >>> 0) + (b[23] << 16) + (b[24] << 8) + b[25]
  if (!totalSamples) return 0
  return Math.round((totalSamples / sampleRate) * 100) / 100
}

const MP3_BITRATE_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const MP3_BITRATE_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const MP3_SR_V1 = [44100, 48000, 32000]
const MP3_SR_V2 = [22050, 24000, 16000]
const MP3_SR_V25 = [11025, 12000, 8000]

function mp3Duration(b: Uint8Array, fileSize: number): number {
  let pos = 0
  let id3Size = 0
  if (b.length >= 10 && String.fromCharCode(b[0], b[1], b[2]) === 'ID3') {
    id3Size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f)
    pos = 10 + id3Size
  }
  const limit = Math.min(b.length - 4, pos + 64 * 1024)
  for (let i = Math.max(0, pos); i < limit; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue
    const verBits = (b[i + 1] >> 3) & 3 // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
    const layerBits = (b[i + 1] >> 1) & 3 // 1=Layer III
    if (layerBits !== 1 || verBits === 1) continue
    const bitrateIdx = (b[i + 2] >> 4) & 15
    const srIdx = (b[i + 2] >> 2) & 3
    if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) continue
    const isV1 = verBits === 3
    const bitrate = (isV1 ? MP3_BITRATE_V1_L3 : MP3_BITRATE_V2_L3)[bitrateIdx] * 1000
    const sampleRate = (isV1 ? MP3_SR_V1 : verBits === 2 ? MP3_SR_V2 : MP3_SR_V25)[srIdx]
    if (!bitrate || !sampleRate) continue
    const mono = ((b[i + 3] >> 6) & 3) === 3
    const sideInfo = isV1 ? (mono ? 17 : 32) : (mono ? 9 : 17)
    const samplesPerFrame = isV1 ? 1152 : 576
    const xingPos = i + 4 + sideInfo
    if (xingPos + 12 <= b.length) {
      const tag = String.fromCharCode(b[xingPos], b[xingPos + 1], b[xingPos + 2], b[xingPos + 3])
      if (tag === 'Xing' || tag === 'Info') {
        const flags = ((b[xingPos + 4] << 24) | (b[xingPos + 5] << 16) | (b[xingPos + 6] << 8) | b[xingPos + 7]) >>> 0
        if (flags & 1) {
          const frames = ((b[xingPos + 8] << 24) | (b[xingPos + 9] << 16) | (b[xingPos + 10] << 8) | b[xingPos + 11]) >>> 0
          if (frames > 0) return Math.round((frames * samplesPerFrame / sampleRate) * 100) / 100
        }
      }
    }
    // CBR 估算:需要完整文件大小
    if (fileSize > 0) {
      const audioBytes = Math.max(0, fileSize - (i))
      const sec = (audioBytes * 8) / bitrate
      if (sec > 0) return Math.round(sec * 100) / 100
    }
    return 0
  }
  return 0
}
