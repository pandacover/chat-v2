// A scripted model for the website's screenshots: Tomo hands work to bots, the bots browse a mock
// page, make an artifact, ask for an approval, and report back.
import { fakeQuery, type Script } from '../../test/fakeQuery'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const systemOf = (o: { systemPrompt?: unknown }) => (o.systemPrompt as { prompt?: string } | undefined)?.prompt ?? ''
const NL = String.fromCharCode(10)

const ART = `<artifact identifier="cafe-comparison" title="Café comparison">
<!doctype html><html><head><style>
body{font-family:system-ui,sans-serif;margin:0;padding:28px;background:#fdfcfc;color:#0c0a09}
h1{font-weight:400;letter-spacing:-.02em;font-size:26px;margin:0 0 4px}
p.sub{color:#777169;margin:0 0 22px;font-size:14px}
.c{display:grid;gap:12px}
.r{display:grid;grid-template-columns:1fr auto;gap:4px 16px;padding:16px 18px;border-radius:14px;background:#fff;box-shadow:0 0 0 1px rgb(0 0 0/.075),0 2px 4px rgb(0 0 0/.04)}
.n{font-weight:600;font-size:15px}.s{font:600 22px ui-monospace,monospace}.d{color:#777169;font-size:13px}
.bar{grid-column:1/-1;height:6px;border-radius:9px;background:#f5f3f1;overflow:hidden}.bar i{display:block;height:100%;background:#2b7fff;border-radius:9px}
</style></head><body><h1>Quiet cafés with good wifi</h1><p class="sub">Ranked by quiet, wifi and seats with outlets</p><div class="c">
<div class="r"><span class="n">Leaf &amp; Ladder</span><span class="s">9.2</span><span class="d">Upstairs room, no music before 2 pm · 120 Mbps</span><div class="bar"><i style="width:92%"></i></div></div>
<div class="r"><span class="n">Northside Roasters</span><span class="s">8.4</span><span class="d">Outlet at every seat · busy at lunch · 85 Mbps</span><div class="bar"><i style="width:84%"></i></div></div>
<div class="r"><span class="n">Margin Coffee</span><span class="s">7.1</span><span class="d">Calm mornings · wifi drops when full · 40 Mbps</span><div class="bar"><i style="width:71%"></i></div></div>
</div></body></html>
</artifact>`

const script: Script = async function* (t) {
  const prompt = t.call.prompt.map((b) => b.text ?? '').join(NL)
  if (t.call.options.persistSession === false) {
    yield* t.text(/caf/i.test(prompt) ? 'Quiet cafés with good wifi' : /installer|Downloads/i.test(prompt) ? 'Tidy Downloads' : 'Weekend plans')
    yield t.result()
    return
  }
  const system = systemOf(t.call.options)
  const last = t.call.prompt.at(-1)?.text ?? ''
  const fromBot = /^<from_bot [^>]*>\n([\s\S]*)\n<\/from_bot>$/.exec(last)
  const said = fromBot?.[1] ?? last

  // Tomo's own chat with the user.
  if (system.includes('this is your one continuous chat with the user')) {
    if (fromBot) {
      if (/caf/i.test(said)) yield* t.text('Scout found them: **Leaf & Ladder** is the quietest, with the fastest wifi. The comparison card is in the job.')
      else yield* t.text('Done: Otto cleared the three installers out of Downloads.')
      yield t.result({ cost: 0.006 })
      return
    }
    if (/caf/i.test(said)) {
      yield* t.tool('mcp__team__start_job', { bot: 'Scout', task: `Find three quiet cafés near the user with good wifi, compare them, and make a comparison card. They asked: ${said}`, title: 'Quiet cafés with good wifi' })
      yield* t.text("Scout's on it. I'll tell you what it finds.")
      yield t.result({ cost: 0.004 })
      return
    }
    if (/installer|Downloads/i.test(said)) {
      yield* t.tool('mcp__team__start_job', { bot: 'Otto', task: `Delete the old installers in the user's Downloads folder. They asked: ${said}`, title: 'Tidy Downloads' })
      yield* t.text("Handed to Otto. It'll ask you before it deletes anything.")
      yield t.result({ cost: 0.004 })
      return
    }
    if (/show me/i.test(said)) {
      yield* t.tool('mcp__team__start_job', { bot: 'Otto', mode: 'teach', task: 'Show the user how to turn on Night light in Windows display settings.', title: 'Turn on Night light' })
      yield* t.text("Otto will walk you through it on your screen, one step at a time.")
      yield t.result({ cost: 0.004 })
      return
    }
    if (/remember|vegetarian/i.test(said)) {
      yield* t.text("Noted: you're vegetarian, and you'd rather cook something quick on weeknights. I'll keep that in mind in every chat from now on.")
      yield t.result({ cost: 0.003 })
      return
    }
    yield* t.text('Happy to help. Tell me a bit more about what you need.')
    yield t.result({ cost: 0.002 })
    return
  }

  // A bot's thread on a job.
  if (/caf/i.test(said)) {
    yield* t.tool('mcp__browser__navigate', { url: process.env.SITE_SHOTS_PAGE ?? 'http://127.0.0.1:1/' })
    yield* t.tool('mcp__browser__wait', { seconds: 1 })
    yield* t.tool('mcp__browser__read', {})
    yield* t.tool('mcp__browser__scroll', { direction: 'down' })
    await sleep(400)
    yield* t.text(
      'I read the reviews for the cafés within a 15-minute walk and kept the three people call quiet and whose wifi holds up on video calls.' +
        NL + NL +
        '1. **Leaf & Ladder**: the upstairs room is the quietest spot nearby, with 40 seats and no music before 2 pm.' + NL +
        '2. **Northside Roasters**: long shared tables and an outlet at every seat. It gets busy at lunch.' + NL +
        '3. **Margin Coffee**: small and calm in the morning. The wifi drops when it fills up.' +
        NL + NL + ART
    )
    yield t.result({ cost: 0.084 })
    return
  }
  if (/installer|Downloads/i.test(said)) {
    yield* t.tool('mcp__computer__look_at_screen')
    yield* t.tool('mcp__computer__click', { x: 100, y: 100 })
    const r = yield* t.tool('mcp__computer__ask_approval', { action: 'Delete 3 installers from Downloads?', detail: `Setup-Zoom.exe${NL}node-v26.msi${NL}vlc-4.0.exe` })
    yield* t.text(r.result?.content[0]?.text?.startsWith('Approved') ? 'Deleted them.' : 'Left them alone.')
    yield t.result({ cost: 0.031 })
    return
  }
  if (/Night light/i.test(said)) {
    yield* t.tool('mcp__computer__look_at_screen')
    const steps = ['Open Settings › System › Display', 'Switch on Night light']
    for (const [i, instruction] of steps.entries()) yield* t.tool('mcp__computer__teach_step', { instruction, step: i + 1, total: steps.length, x: 300, y: 200 + i * 60 })
    yield* t.text('Night light is on. It turns itself on at sunset from now on.')
    yield t.result({ cost: 0.02 })
    return
  }
  yield* t.text('A stand-in reply.')
  yield t.result({ cost: 0.01 })
}

export const { query } = fakeQuery(script)
