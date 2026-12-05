// Voice input on OpenAI (src/main/stt.ts): what is sent, a refreshed ChatGPT token on 401, and
// which refusals count as "these credentials may not" (Speech.ts falls back on those).
import { describe, expect, test } from 'bun:test'
import { normalizeSettings } from '../src/main/services/SettingsStore'
import { SttError, openAiLanguage, transcribeWithOpenAI } from '../src/main/stt'

const audio = new Uint8Array([1, 2, 3]) as Uint8Array<ArrayBuffer>

const fakeFetch = (answers: Array<{ status: number; body: unknown }>) => {
  const calls: Array<{ url: string; auth: string; fields: Record<string, string> }> = []
  const fetch = async (url: string, init: RequestInit) => {
    const form = init.body as FormData
    const fields: Record<string, string> = {}
    for (const [k, v] of form.entries()) fields[k] = typeof v === 'string' ? v : `file:${(v as File).name}`
    calls.push({ url, auth: String((init.headers as Record<string, string>).authorization), fields })
    const a = answers.shift()!
    return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status })
  }
  return { fetch, calls }
}

describe('transcribeWithOpenAI', () => {
  test('posts the recording, model and language to /audio/transcriptions', async () => {
    const f = fakeFetch([{ status: 200, body: { text: ' hello there ' } }])
    const text = await transcribeWithOpenAI(audio, 'audio/webm;codecs=opus', {
      model: 'gpt-4o-transcribe',
      language: 'EN',
      bearer: { kind: 'apiKey', key: 'sk-test' },
      fetch: f.fetch,
      baseURL: 'https://api.test/v1/'
    })
    expect(text).toBe('hello there')
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]!.url).toBe('https://api.test/v1/audio/transcriptions')
    expect(f.calls[0]!.auth).toBe('Bearer sk-test')
    expect(f.calls[0]!.fields).toEqual({ file: 'file:recording.webm', model: 'gpt-4o-transcribe', response_format: 'json', language: 'en' })
  })

  test('a ChatGPT token refused with 401 is refreshed once, then sent again', async () => {
    const f = fakeFetch([
      { status: 401, body: { error: { message: 'expired' } } },
      { status: 200, body: { text: 'ok' } }
    ])
    let token = 'old'
    const text = await transcribeWithOpenAI(audio, 'audio/webm', {
      model: 'gpt-4o-transcribe',
      language: '',
      bearer: { kind: 'chatgpt', token: async () => token, refresh: async () => (token = 'new') },
      fetch: f.fetch,
      baseURL: 'https://api.test/v1'
    })
    expect(text).toBe('ok')
    expect(f.calls.map((c) => c.auth)).toEqual(['Bearer old', 'Bearer new'])
    expect(f.calls[0]!.fields.language).toBeUndefined()
  })

  test('403 and 404 are refusals (worth a fallback); 400 is not', async () => {
    for (const [status, refused] of [
      [403, true],
      [404, true],
      [400, false]
    ] as const) {
      const f = fakeFetch([{ status, body: { error: { message: 'nope' } } }])
      const err = await transcribeWithOpenAI(audio, 'audio/webm', {
        model: 'gpt-4o-transcribe',
        language: '',
        bearer: { kind: 'apiKey', key: 'k' },
        fetch: f.fetch,
        baseURL: 'https://api.test/v1'
      }).catch((e) => e)
      expect(err).toBeInstanceOf(SttError)
      expect((err as SttError).refused).toBe(refused)
      expect((err as SttError).message).toBe(`OpenAI ${status}: nope`)
    }
  })

  test('only two-letter language codes are sent', () => {
    expect(openAiLanguage('fr')).toBe('fr')
    expect(openAiLanguage(' De ')).toBe('de')
    expect(openAiLanguage('eng')).toBeNull()
    expect(openAiLanguage('')).toBeNull()
  })
})

describe('voice settings', () => {
  test('a Scribe model kept from before moves to OpenAI by default', () => {
    const s = normalizeSettings({ sttModel: 'scribe_v2' })
    expect(s.sttProvider).toBe('openai')
    expect(s.sttModel).toBe('gpt-4o-transcribe')
  })
  test('ElevenLabs, when picked, keeps a Scribe model and replaces any other', () => {
    expect(normalizeSettings({ sttProvider: 'elevenlabs', sttModel: 'scribe_v1' }).sttModel).toBe('scribe_v1')
    expect(normalizeSettings({ sttProvider: 'elevenlabs', sttModel: 'gpt-4o-transcribe' }).sttModel).toBe('scribe_v2')
  })
  test('an OpenAI model the user set is kept', () => {
    expect(normalizeSettings({ sttModel: 'gpt-4o-mini-transcribe' }).sttModel).toBe('gpt-4o-mini-transcribe')
  })
})
