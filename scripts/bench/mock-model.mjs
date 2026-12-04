// A stand-in model API for the benchmark: answers at once, so what a reply takes is Tomo's own
// overhead. It speaks both Anthropic's Messages API (/v1/messages) and OpenAI's Responses API
// (/responses), streaming or not, and records when each model request arrived and ended.
//
//   const mock = await startMock()   // { url, port, requests, close }
import { createServer } from 'node:http'

export const REPLY = 'Benchmark reply.'

const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  res.end()
}

const anthropic = (body, res) => {
  const id = `msg_${Math.random().toString(36).slice(2)}`
  const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const message = { id, type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: REPLY }], stop_reason: 'end_turn', stop_sequence: null, usage }
  if (!body.stream) return res.writeHead(200, { 'content-type': 'application/json' }), res.end(JSON.stringify(message))
  sse(res, [
    ['message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }],
    ['message_stop', { type: 'message_stop' }]
  ])
}

const openai = (body, res) => {
  const id = `resp_${Math.random().toString(36).slice(2)}`
  const item = { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: REPLY, annotations: [] }] }
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 }
  const response = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: body.model, output: [item], usage }
  if (!body.stream) return res.writeHead(200, { 'content-type': 'application/json' }), res.end(JSON.stringify(response))
  let n = 0
  const ev = (type, data) => [type, { type, sequence_number: n++, ...data }]
  sse(res, [
    ev('response.created', { response: { ...response, status: 'in_progress', output: [], usage: null } }),
    ev('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } }),
    ev('response.content_part.added', { output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }),
    ev('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta: REPLY }),
    ev('response.output_text.done', { output_index: 0, item_id: item.id, content_index: 0, text: REPLY }),
    ev('response.content_part.done', { output_index: 0, item_id: item.id, content_index: 0, part: item.content[0] }),
    ev('response.output_item.done', { output_index: 0, item }),
    ev('response.completed', { response })
  ])
}

export const startMock = (port = 0) =>
  new Promise((resolve) => {
    /** Model requests: when each arrived and ended (performance.now() of this process + its time origin). */
    const requests = []
    const server = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const at = Date.now()
        let body = {}
        try {
          body = raw ? JSON.parse(raw) : {}
        } catch {}
        const path = (req.url ?? '').split('?')[0]
        const done = (api) => requests.push({ api, path, at, end: Date.now() })
        if (req.method === 'POST' && /\/messages\/count_tokens$/.test(path)) return res.writeHead(200, { 'content-type': 'application/json' }), res.end('{"input_tokens":10}')
        if (req.method === 'POST' && /\/messages$/.test(path)) return anthropic(body, res), done('anthropic')
        if (req.method === 'POST' && /\/responses$/.test(path)) return openai(body, res), done('openai')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      })
    })
    server.listen(port, '127.0.0.1', () => {
      const { port: p } = server.address()
      resolve({ url: `http://127.0.0.1:${p}`, port: p, requests, close: () => new Promise((r) => server.close(() => r())) })
    })
  })
