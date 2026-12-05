// CHAT_V2_FAKE_QUERY for the asks smoke test (smoke.mjs bundles this to CommonJS): a scripted model
// that asks the user on cards. "pick a layout" asks a choice with previews; "need my token" and
// "need my pin" ask for secrets; each reply then says what its tool answered, so the test can read it.
import { fakeQuery, type Script } from '../fakeQuery'

const script: Script = async function* (t) {
  if (t.call.options.persistSession === false) {
    yield* t.text('Asks')
    yield t.result()
    return
  }
  const said = t.call.prompt.at(-1)?.text ?? ''
  const answered = (r: { result?: { content?: Array<{ text?: string }> } | null }) => (r.result?.content ?? []).map((c) => c.text ?? '').join(' ')
  if (/pick a layout/i.test(said)) {
    const r = yield* t.tool('mcp__ask__ask_user', {
      question: 'Which layout should the pricing page use?',
      options: [
        { label: 'Three columns', detail: 'Recommended: plans side by side, easiest to compare', preview: '┌──────┐ ┌──────┐ ┌──────┐\n│ Free │ │ Pro  │ │ Team │\n│ $0   │ │ $12  │ │ $30  │\n└──────┘ └──────┘ └──────┘' },
        { label: 'One table', detail: 'Every feature as a row, plans as columns', preview: '            Free   Pro   Team\nProjects     3     ∞      ∞\nSeats        1     1     10\nSupport      –    mail  phone' },
        { label: 'A slider', detail: 'One card; drag to pick a team size' }
      ]
    })
    yield* t.text(`Tool said: ${answered(r)}`)
    yield t.result()
    return
  }
  const secret = /need my (token|pin)/i.exec(said)
  if (secret) {
    const pin = secret[1]!.toLowerCase() === 'pin'
    const r = yield* t.tool('mcp__ask__request_secret', {
      label: pin ? 'Bank PIN' : 'GitHub token',
      reason: pin ? 'To sign in to the bank site for the statement.' : 'To open a pull request on your repository.',
      name: pin ? 'bank-pin' : 'github-token'
    })
    yield* t.text(`Tool said: ${answered(r)}`)
    yield t.result()
    return
  }
  if (/start a bank login job/i.test(said)) {
    yield* t.tool('mcp__team__start_job', { bot: 'yourself', task: 'Log in to the bank site for the statement.', title: 'Bank login' })
    yield* t.text('Started the bank login job.')
    yield t.result()
    return
  }
  // In the job's own thread: it needs the password, asked on a card while the user is in Tomo's chat.
  if (/log in to the bank site/i.test(said)) {
    const r = yield* t.tool('mcp__ask__request_secret', { label: 'Bank password', reason: 'To sign in for the statement.', name: 'bank-password' })
    yield* t.text(`Job tool said: ${answered(r)}`)
    yield t.result()
    return
  }
  if (/make it dark/i.test(said)) {
    const r = yield* t.tool('mcp__app__change_setting', { setting: 'theme', value: 'dark' })
    yield* t.text(`Tool said: ${answered(r)}`)
    yield t.result()
    return
  }
  if (/connect (the )?git/i.test(said)) {
    const r = yield* t.tool('mcp__app__add_mcp_server', {
      name: 'github',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: '{{secret:github-token}}' }
    })
    yield* t.text(`Tool said: ${answered(r)}`)
    yield t.result()
    return
  }
  if (/remove (the )?git/i.test(said)) {
    const r = yield* t.tool('mcp__app__remove_mcp_server', { server: 'github' })
    yield* t.text(`Tool said: ${answered(r)}`)
    yield t.result()
    return
  }
  if (/what secrets/i.test(said)) {
    const r = yield* t.tool('mcp__ask__list_secrets', {})
    yield* t.text(`Tool said: ${answered(r)}`)
    yield t.result()
    return
  }
  yield* t.text(`You said: ${said.slice(0, 80)}`)
  yield t.result()
}

export const { query } = fakeQuery(script)
