// CHAT_V2_FAKE_QUERY for the watch smoke test: "need my token" asks for a secret; "watch the status"
// watches the smoke's local server (WATCH_BASE); "watch privately" watches an https address with
// the saved token in a header (the user's OK first). A watch's wake is answered in a line. Each
// reply says what its tool answered, so the test can read it.
import { fakeQuery, type Script } from '../fakeQuery'

const text = (r: { permission: { behavior: string; message?: string }; result?: { content?: Array<{ text?: string }> } | null }) =>
  r.permission.behavior === 'deny' ? `denied: ${r.permission.message}` : (r.result?.content ?? []).map((c) => c.text ?? '').join(' ')

const script: Script = async function* (t) {
  if (t.call.options.persistSession === false) {
    yield* t.text('Status watch')
    yield t.result()
    return
  }
  const said = t.call.prompt.at(-1)?.text ?? ''
  const reply = async function* (r: Parameters<typeof text>[0]) {
    yield* t.text(`Tool said: ${text(r)}`)
    yield t.result()
  }
  if (/^\[Watch \w+ /.test(said.trim()) || /\[Watch \w+ /.test(said)) {
    yield* t.text(/stopped watching/.test(said) ? 'The watch stopped; I will tell the user.' : 'The site is back up, as you asked to hear.')
    yield t.result()
    return
  }
  if (/need my token/i.test(said)) {
    yield* reply(yield* t.tool('mcp__ask__request_secret', { label: 'Status token', reason: 'To read your private status page.', name: 'status-token' }))
    return
  }
  if (/watch the status/i.test(said)) {
    yield* reply(
      yield* t.tool('mcp__schedule__watch_for_change', {
        what: `${process.env.WATCH_BASE}/status`,
        fields: ['status', 'version'],
        message: 'Tell the user the site is back, and which version is live.'
      })
    )
    return
  }
  if (/start a pr job/i.test(said)) {
    yield* t.tool('mcp__team__start_job', { bot: 'yourself', task: 'Watch pull request 42 and review it once its checks finish.', title: 'Review PR 42' })
    yield* t.text('Started the PR job.')
    yield t.result()
    return
  }
  if (/watch pull request 42/i.test(said)) {
    yield* reply(yield* t.tool('mcp__schedule__watch_for_change', { what: 'https://github.com/acme/app/pull/42', message: 'Review PR 42 now that its checks are done.' }))
    return
  }
  if (/watch privately/i.test(said)) {
    yield* reply(
      yield* t.tool('mcp__schedule__watch_for_change', {
        what: 'https://127.0.0.1:9/private/status',
        fields: ['status'],
        headers: { Authorization: 'Bearer {{secret:status-token}}' },
        message: 'Say when the private status changes.'
      })
    )
    return
  }
  yield* t.text(`Done: ${said.slice(0, 40)}`)
  yield t.result()
}

export const { query } = fakeQuery(script)
