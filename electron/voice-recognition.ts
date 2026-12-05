import { createHash, createHmac } from 'node:crypto'
import * as https from 'node:https'

const SERVICE = 'asr'
const HOST = 'asr.tencentcloudapi.com'
const ACTION = 'SentenceRecognition'
const VERSION = '2019-06-14'
// Tencent documents a 3 MB limit after base64 encoding the audio.
const MAX_AUDIO_BYTES = Math.floor((3 * 1024 * 1024 * 3) / 4)
const MAX_AUDIO_SECONDS = 60
const MAX_RESPONSE_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 35_000

export { BUILT_IN_TENCENT_ASR_CREDENTIALS } from './voice-credentials.generated'

export type VoiceRecognitionLanguage = 'zh' | 'en'

export interface VoiceRecognitionResult {
  text: string
  requestId?: string
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest()
}

/** Parse the WAV chunks so a modified renderer cannot exceed the per-request cost cap. */
function wavDurationSeconds(bytes: Buffer): number {
  let offset = 12
  let sampleRate = 0
  let channels = 0
  let bitsPerSample = 0
  let dataBytes = 0
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    if (id === 'fmt ' && size >= 16 && offset + 24 <= bytes.length) {
      channels = bytes.readUInt16LE(offset + 10)
      sampleRate = bytes.readUInt32LE(offset + 12)
      bitsPerSample = bytes.readUInt16LE(offset + 22)
    } else if (id === 'data') {
      dataBytes = Math.min(size, Math.max(0, bytes.length - offset - 8))
      break
    }
    offset += 8 + size + (size % 2)
  }
  if (!sampleRate || !channels || !bitsPerSample) return 0
  return dataBytes / (sampleRate * channels * (bitsPerSample / 8))
}

function cleanCredential(value: unknown, name: string, maxBytes = 512): string {
  if (typeof value !== 'string') throw new Error(`voice-${name}-invalid`)
  const trimmed = value.trim()
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > maxBytes) throw new Error(`voice-${name}-invalid`)
  return trimmed
}

function signedHeaders(secretId: string, secretKey: string, body: string, timestamp: number): string {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${HOST}\n`
  const signedHeaderNames = 'content-type;host'
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaderNames}\n${sha256(body)}`
  const credentialScope = `${date}/${SERVICE}/tc3_request`
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256(canonicalRequest)}`
  const secretDate = hmac(`TC3${secretKey}`, date)
  const secretService = hmac(secretDate, SERVICE)
  const secretSigning = hmac(secretService, 'tc3_request')
  const signature = createHmac('sha256', secretSigning).update(stringToSign).digest('hex')
  return `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaderNames}, Signature=${signature}`
}

function requestTencent(body: string, secretId: string, secretKey: string, timestamp: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: HOST,
      port: 443,
      path: '/',
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        Host: HOST,
        'X-TC-Action': ACTION,
        'X-TC-Version': VERSION,
        'X-TC-Timestamp': String(timestamp),
        Authorization: signedHeaders(secretId, secretKey, body, timestamp),
      },
    }, (response) => {
      const chunks: Buffer[] = []
      let total = 0
      response.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total <= MAX_RESPONSE_BYTES) chunks.push(chunk)
      })
      response.on('end', () => {
        if (total > MAX_RESPONSE_BYTES) {
          reject(new Error('voice-recognition-response-too-large'))
          return
        }
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown
        try { parsed = JSON.parse(text) } catch { reject(new Error('voice-recognition-invalid-response')); return }
        if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) {
          reject(new Error('voice-recognition-http-error'))
          return
        }
        resolve(parsed)
      })
      response.on('error', () => reject(new Error('voice-recognition-network-error')))
    })
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error('voice-recognition-timeout')))
    request.on('error', (error: NodeJS.ErrnoException) => {
      if (error.message === 'voice-recognition-timeout') reject(error)
      else reject(new Error('voice-recognition-network-error'))
    })
    request.end(body)
  })
}

function parseResult(payload: unknown): VoiceRecognitionResult {
  const response = (payload as { Response?: unknown } | null)?.Response
  if (!response || typeof response !== 'object') throw new Error('voice-recognition-invalid-response')
  const error = (response as { Error?: unknown }).Error
  if (error && typeof error === 'object') {
    // Do not relay Tencent's message because it may contain request metadata.
    throw new Error('voice-recognition-provider-error')
  }
  const result = (response as { Result?: unknown }).Result
  if (typeof result !== 'string') throw new Error('voice-recognition-empty-result')
  return {
    text: result.trim(),
    requestId: typeof (response as { RequestId?: unknown }).RequestId === 'string'
      ? (response as { RequestId: string }).RequestId
      : undefined,
  }
}

/** Credentials are supplied by the caller so this module never owns or serializes secret storage. */
export async function recognizeTencentSentence(
  audio: Uint8Array | ArrayBuffer,
  secretId: string,
  secretKey: string,
  language: VoiceRecognitionLanguage,
): Promise<VoiceRecognitionResult> {
  const id = cleanCredential(secretId, 'secret-id')
  const key = cleanCredential(secretKey, 'secret-key')
  const bytes = audio instanceof Uint8Array ? Buffer.from(audio) : Buffer.from(new Uint8Array(audio))
  if (bytes.length < 44) throw new Error('voice-recognition-audio-too-short')
  if (bytes.length > MAX_AUDIO_BYTES) throw new Error('voice-recognition-audio-too-large')
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WAVE') {
    throw new Error('voice-recognition-invalid-audio')
  }
  if (wavDurationSeconds(bytes) > MAX_AUDIO_SECONDS) {
    throw new Error('voice-recognition-audio-too-long')
  }
  const body = JSON.stringify({
    EngSerViceType: language === 'en' ? '16k_en' : '16k_zh',
    SourceType: 1,
    VoiceFormat: 'wav',
    Data: bytes.toString('base64'),
    DataLen: bytes.length,
  })
  const payload = await requestTencent(body, id, key, Math.floor(Date.now() / 1000))
  return parseResult(payload)
}

