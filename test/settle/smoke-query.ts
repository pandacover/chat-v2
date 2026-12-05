// CHAT_V2_FAKE_QUERY for the settle smoke test: Tomo hands itself three jobs on "start the jobs",
// each thread answers in a line, and "tidy up my jobs" finishes the quiet ones (finish_quiet_jobs).
import { fakeQuery, type Script } from '../fakeQuery'

const script: Script = async function* (t) {
  if (t.call.options.persistSession === false) {
    yield* t.text('Jobs')
    yield t.result()
    return
  }
  const said = t.call.prompt.at(-1)?.text ?? ''
  const text = (r: { result?: { content?: Array<{ text?: string }> } | null }) => (r.result?.content ?? []).map((c) => c.text ?? '').join(' ')
  if (/start the jobs/i.test(said)) {
    for (const title of ['Alpha job', 'Beta job', 'Gamma job']) yield* t.tool('mcp__team__start_job', { bot: 'yourself', task: `Do the ${title}.`, title })
    yield* t.text('Started three jobs.')
    yield t.result()
    return
  }
  if (/tidy up/i.test(said)) {
    const r = yield* t.tool('mcp__app__finish_quiet_jobs', {})
    yield* t.text(`Tool said: ${text(r)}`)
    yield t.result()
    return
  }
  yield* t.text(`Done: ${said.slice(0, 40)}`)
  yield t.result()
}

export const { query } = fakeQuery(script)
