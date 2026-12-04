import { describe, expect, test } from 'bun:test'
import { parseContent, parseContentCached } from '../src/shared/artifacts'
import { makeLineBuffer } from '../src/shared/lines'
import { approvalOf, splitSteps, stepLine, summarizeSteps, withApprovals } from '../src/shared/steps'
import { normalizeSettings, DEFAULT_SETTINGS } from '../src/main/services/SettingsStore'
import { classify } from '../src/main/services/Attachments'
import { cleanTitle } from '../src/main/services/Chat'
import { clipElements } from '../src/main/agent/browser'
import { apiErrorOf, failureLine } from '../src/main/agent/driver'
import { AD_HOSTS, adUrlPatterns } from '../src/shared/blocklist'

const feed = (deltas: string[]) => {
  const buf = makeLineBuffer()
  const out = deltas.flatMap((d) => buf.push(d))
  return [...out, ...buf.flush()]
}

describe('line buffer', () => {
  test('emits nothing until a newline arrives', () => {
    const buf = makeLineBuffer()
    expect(buf.push('Hel')).toEqual([])
    expect(buf.push('lo')).toEqual([])
    expect(buf.push(' world\nnext')).toEqual(['Hello world'])
    expect(buf.flush()).toEqual(['next'])
    expect(buf.flush()).toEqual([])
  })

  test('handles several lines in one delta and empty lines', () => {
    expect(feed(['a\n\nb\nc'])).toEqual(['a', '', 'b', 'c'])
  })

  test('strips \\r\\n even when split across deltas', () => {
    expect(feed(['one\r', '\ntwo\r\n'])).toEqual(['one', 'two'])
  })

  test('trailing newline produces no phantom empty line', () => {
    expect(feed(['x\n'])).toEqual(['x'])
  })

  test('character-by-character input reassembles identically', () => {
    const text = 'line 1\n```js\nconst a = 1\n```\n\nlast'
    expect(feed(text.split('')).join('\n')).toBe(text)
  })
})

describe('artifacts', () => {
  test('splits text and complete artifacts', () => {
    const blocks = parseContent(
      'Here you go:\n<artifact identifier="clock" title="Clock">\n<!doctype html><p>hi</p>\n</artifact>\nEnjoy.'
    )
    expect(blocks).toEqual([
      { type: 'text', content: 'Here you go:\n' },
      { type: 'artifact', identifier: 'clock', title: 'Clock', content: '<!doctype html><p>hi</p>', complete: true },
      { type: 'text', content: '\nEnjoy.' }
    ])
  })

  test('marks an unterminated artifact as incomplete and strips code fences', () => {
    const blocks = parseContent('<artifact identifier="a" title="A">\n```html\n<div>')
    expect(blocks).toEqual([{ type: 'artifact', identifier: 'a', title: 'A', content: '```html\n<div>', complete: false }])
    const fenced = parseContent('<artifact title="B">\n```html\n<b>x</b>\n```\n</artifact>')
    expect(fenced[0]).toMatchObject({ content: '<b>x</b>', identifier: 'artifact-1', complete: true })
  })

  test('the cached parse gives what parseContent does, and the same blocks for the same text', () => {
    for (const content of ['', '  \n ', 'Just prose.', 'Before <artifact identifier="x" title="X">\n<p>hi</p>\n</artifact> after', '<ARTIFACT id="y">\n<b>', 'a\n\nb']) {
      expect([...parseContentCached(content)]).toEqual(parseContent(content))
    }
    const text = 'Hello <artifact identifier="z" title="Z">\n<i>z</i>\n</artifact>'
    expect(parseContentCached(text)).toBe(parseContentCached(['Hello ', '<artifact identifier="z" title="Z">\n<i>z</i>\n</artifact>'].join('')))
  })

  test('keyed by message, a reply being written replaces its entry and is parsed afresh', () => {
    const first = parseContentCached('<artifact identifier="k" title="K">\n<b>', 'message-1')
    expect(first).toEqual([{ type: 'artifact', identifier: 'k', title: 'K', content: '<b>', complete: false }])
    const next = parseContentCached('<artifact identifier="k" title="K">\n<b>x</b>\n</artifact>', 'message-1')
    expect(next).toEqual([{ type: 'artifact', identifier: 'k', title: 'K', content: '<b>x</b>', complete: true }])
    expect(parseContentCached('<artifact identifier="k" title="K">\n<b>x</b>\n</artifact>', 'message-1')).toBe(next)
  })
})

describe('ad and tracker blocklist', () => {
  /** Hosts pages need to load, sign in or prove they're human: none may be blocked. */
  const NEEDED = [
    'google.com',
    'www.google.com',
    'accounts.google.com',
    'gstatic.com',
    'googleapis.com',
    'recaptcha.net',
    'youtube.com',
    'ytimg.com',
    'yahoo.com',
    'wikipedia.org',
    'fandom.com',
    'static.wikia.nocookie.net',
    'reddit.com',
    'github.com',
    'duckduckgo.com',
    'bing.com',
    'amazon.com',
    'cloudfront.net',
    'cdn.jsdelivr.net',
    'cdnjs.cloudflare.com',
    'challenges.cloudflare.com',
    'hcaptcha.com',
    'cdn.cookielaw.org',
    'consent.cookiebot.com',
    'cmp.inmobi.com',
    'js.stripe.com'
  ]
  const covers = (entry: string, host: string) => host === entry || host.endsWith(`.${entry}`)

  test('lists bare host names, once each', () => {
    for (const host of AD_HOSTS) expect(host).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/)
    expect(new Set(AD_HOSTS).size).toBe(AD_HOSTS.length)
  })

  test("blocks the ad exchanges that filled a wiki page with iframes, never the hosts pages need", () => {
    for (const host of ['securepubads.g.doubleclick.net', 's.amazon-adsystem.com', 'eus.rubiconproject.com', 'simage2.pubmatic.com', 'sync.inmobi.com', 'c2shb.pubgw.yahoo.com'])
      expect(AD_HOSTS.some((e) => covers(e, host))).toBe(true)
    for (const host of NEEDED) expect(AD_HOSTS.filter((e) => covers(e, host))).toEqual([])
  })

  test('each host becomes a pattern for it and its subdomains', () => {
    expect(adUrlPatterns(['doubleclick.net'])).toEqual(['*://*.doubleclick.net/*'])
    expect(adUrlPatterns()).toHaveLength(AD_HOSTS.length)
  })
})

describe('settings', () => {
  test('falls back to defaults for bad values, and drops keys it does not know', () => {
    expect(normalizeSettings({ effort: 'extreme', auth: 'magic', alwaysOnTop: 'yes', systemPrompt: 'Be brief.', temperature: 0.3 })).toEqual({
      ...DEFAULT_SETTINGS,
      systemPrompt: 'Be brief.'
    })
  })

  test("OpenRouter's and Claude's models from before become OpenAI's; '' still turns titles and memory off", () => {
    expect(normalizeSettings({ defaultModel: 'claude-sonnet-5-5', titleModel: 'claude-haiku-5-5' })).toMatchObject({ defaultModel: DEFAULT_SETTINGS.defaultModel, titleModel: DEFAULT_SETTINGS.titleModel })
    const old = normalizeSettings({ defaultModel: 'deepseek/deepseek-v4.1-flash', titleModel: 'mistralai/mistral-nemo', memoryModel: '', pdfEngine: 'native', visionModel: 'x/y' })
    expect(old).toEqual({ ...DEFAULT_SETTINGS, memoryModel: '' })
    expect(normalizeSettings({ defaultModel: 'gpt-6.2-astra', titleModel: '', auth: 'apiKey', effort: 'max' })).toMatchObject({
      defaultModel: 'gpt-6.2-astra',
      titleModel: '',
      auth: 'apiKey',
      effort: 'max'
    })
  })
})

describe('titles', () => {
  test('strips what small models wrap a title in', () => {
    expect(cleanTitle('Debugging a React hook')).toBe('Debugging a React hook')
    expect(cleanTitle('"Debugging a React hook."')).toBe('Debugging a React hook')
    expect(cleanTitle('\nTitle: **Weekend trip to Goa**.\n\nThis title sums up the request.')).toBe('Weekend trip to Goa')
    expect(cleanTitle('## “Résumé tips”')).toBe('Résumé tips')
    expect(cleanTitle('Why is the sky blue?')).toBe('Why is the sky blue?')
    expect(cleanTitle(' \n"" ')).toBeNull()
    expect(cleanTitle('word '.repeat(20))).toHaveLength(58)
  })
})

describe('attachments', () => {
  test('classifies uploads', () => {
    expect(classify('a.png', 'image/png')).toBe('image')
    expect(classify('doc.pdf', '')).toBe('pdf')
    expect(classify('main.rs', '')).toBe('text')
    expect(classify('data.json', 'application/json')).toBe('text')
    expect(classify('movie.mp4', 'video/mp4')).toBe('video')
    expect(classify('clip.MOV', '')).toBe('video')
    expect(classify('screen.webm', 'video/webm')).toBe('video')
    expect(classify('voice.webm', 'audio/webm')).toBe('audio')
    expect(classify('odd.bin', 'video/x-something')).toBe('video')
    // Chromium calls TypeScript files video/mp2t: still text.
    expect(classify('main.ts', 'video/mp2t')).toBe('text')
  })
})

describe('steps', () => {
  test('step lines group into runs and summarise for history', () => {
    const content = [
      'Let me look.',
      stepLine({ tool: 'browser_navigate', label: 'Opened example.com', ok: true }),
      stepLine({ tool: 'browser_click', label: 'Clicked “Buy”', ok: true }),
      'Done.'
    ].join('\n')
    const segments = splitSteps(content)
    expect(segments.map((s) => s.type)).toEqual(['text', 'steps', 'text'])
    expect(segments[1]).toMatchObject({ steps: [{ label: 'Opened example.com' }, { label: 'Clicked “Buy”' }] })
    expect(summarizeSteps(content)).toBe('Let me look.\n[Used the browser: Opened example.com; Clicked “Buy”]\nDone.')
    expect(summarizeSteps(stepLine({ tool: 'memory_recall', label: 'Recalled “Kyoto”', ok: true }))).toBe('[Used memory: Recalled “Kyoto”]')
  })

  test('an approval a bot gave for the user stands on its own, in order, with who, what and why', () => {
    const content = [
      stepLine({ tool: 'team_message', label: 'Asked Builder', ok: true }),
      stepLine({ tool: 'team_deputy', label: 'Tomo approved for you: Ask Builder to write the notes', ok: true, by: 'Tomo', detail: 'You let me approve this job.' }),
      stepLine({ tool: 'team_message', label: 'Builder answered', ok: true })
    ].join('\n')
    const [run] = splitSteps(content)
    const parts = withApprovals(run!.type === 'steps' ? run!.steps : [])
    expect(parts.map((p) => p.type)).toEqual(['steps', 'approved', 'steps'])
    expect(parts[1]!.type === 'approved' && approvalOf(parts[1]!.step)).toEqual({ by: 'Tomo', action: 'Ask Builder to write the notes', why: 'You let me approve this job.' })
    // A step saved before steps carried who approved: read from its label.
    expect(approvalOf({ tool: 'team_deputy', label: 'Kit approved for you: Run tests', ok: true })).toEqual({ by: 'Kit', action: 'Run tests', why: null })
    expect(approvalOf({ tool: 'team_message', label: 'Asked Builder', ok: true })).toBeNull()
    // A run with no approval is left as it is.
    const plain = [{ tool: 'browser_click', label: 'Clicked', ok: true }]
    expect(withApprovals(plain)).toEqual([{ type: 'steps', steps: plain }])
  })

  test('text without steps is one segment, and blank text none', () => {
    expect(splitSteps('Line one\n\nLine two')).toEqual([{ type: 'text', content: 'Line one\n\nLine two' }])
    expect(splitSteps(' \n ')).toEqual([])
    expect(splitSteps('')).toEqual([])
  })
})

describe('lists', async () => {
  const { continueList, indentList, renumberList } = await import('../src/renderer/src/lib/lists')
  type Edit = { value: string; start: number; end: number } | null
  // `|` marks the caret, in the input and in what comes back.
  const run = (f: (value: string, start: number, end: number) => Edit, text: string) => {
    const at = text.indexOf('|')
    const out = f(text.slice(0, at) + text.slice(at + 1), at, at)
    return out && `${out.value.slice(0, out.start)}|${out.value.slice(out.start)}`
  }
  const enter = (text: string) => run(continueList, text)
  const tab = (text: string) => run((v, s, e) => indentList(v, s, e, false), text)
  const untab = (text: string) => run((v, s, e) => indentList(v, s, e, true), text)

  test('Shift+Enter starts the next item', () => {
    expect(enter('- milk|')).toBe('- milk\n- |')
    expect(enter('* milk|')).toBe('* milk\n* |')
    expect(enter('1. milk|')).toBe('1. milk\n2. |')
    expect(enter('9) milk|')).toBe('9) milk\n10) |')
    expect(enter('  - [x] milk|')).toBe('  - [x] milk\n  - [ ] |')
    // Text after the caret moves to the new item.
    expect(enter('1. milk |and eggs')).toBe('1. milk\n2. |and eggs')
    expect(enter('- |milk')).toBe('- \n- |milk')
  })

  test('a new item in the middle of a numbered list renumbers the ones after it', () => {
    expect(enter('1. a|\n2. b\n   1. nested\n3. c')).toBe('1. a\n2. |\n3. b\n   1. nested\n4. c')
  })

  test('Shift+Enter on an empty item ends the list, or moves a nested one out a level', () => {
    expect(enter('- a\n- |')).toBe('- a\n|')
    expect(enter('1. a\n2. |')).toBe('1. a\n|')
    expect(enter('- a\n- [ ] |')).toBe('- a\n|')
    expect(enter('1. a\n   - b\n   - |')).toBe('1. a\n   - b\n2. |')
    expect(enter('- a\n  - |\n- c')).toBe('- a\n- |\n- c')
  })

  test('Shift+Enter outside a list is an ordinary line break', () => {
    expect(enter('hello|')).toBeNull()
    expect(enter('|- a')).toBeNull()
    expect(enter('-5 degrees|')).toBeNull()
    expect(enter('```\n- a|')).toBeNull()
  })

  test('Tab nests an item under the one before it, Shift+Tab moves it back', () => {
    expect(tab('1. a\n2. b|\n3. c')).toBe('1. a\n   1. b|\n2. c')
    expect(tab('- a\n- b|\n  - c')).toBe('- a\n  - b|\n    - c')
    // It joins a sub-list that is already there, taking its marker.
    expect(tab('1. a\n   - x\n2. b|')).toBe('1. a\n   - x\n   - b|')
    expect(tab('1. a\n   1. x\n2. b|')).toBe('1. a\n   1. x\n   2. b|')
    expect(untab('1. a\n   1. b|\n2. c')).toBe('1. a\n2. b|\n3. c')
    expect(untab('1. a\n   - b|\n2. c')).toBe('1. a\n2. b|\n3. c')
    expect(untab('- a\n  - b|\n    - c')).toBe('- a\n- b|\n  - c')
  })

  test('Tab leaves focus navigation alone when there is nothing to move', () => {
    expect(tab('- first|')).toBeNull()
    expect(tab('plain text|')).toBeNull()
    expect(untab('- top|')).toBeNull()
  })

  test('Tab moves every selected item', () => {
    const value = '1. a\n2. b\n3. c\n4. d'
    const out = indentList(value, value.indexOf('b'), value.indexOf('c') + 1, false)
    expect(out?.value).toBe('1. a\n   1. b\n   2. c\n2. d')
    expect(out && out.value.slice(out.start, out.end)).toBe('b\n   2. c')
  })

  test('renumbering keeps the first number and stops at the end of the list', () => {
    expect(run(renumberList, '1. a\n3. c|')).toBe('1. a\n2. c|')
    expect(run(renumberList, '5. a\n7. b|\n8. c')).toBe('5. a\n6. b|\n7. c')
    expect(run(renumberList, '1. a\n2. b|')).toBeNull()
    expect(run(renumberList, '1. a\n\n1. b|')).toBeNull()
    expect(run(renumberList, 'Pros:\n1. a\nCons:\n1. b|')).toBeNull()
  })
})

describe('quoting', () => {
  test('quotes the selection as Markdown with the reply under it', async () => {
    const { citation } = await import('../src/renderer/src/lib/quote')
    expect(citation('  First paragraph.\n\n\n\nSecond one.  ', ' Why? ')).toBe('> First paragraph.\n>\n> Second one.\n\nWhy?')
    expect(citation('const a = 1\n  return a')).toBe('> const a = 1\n>   return a')
  })
})

describe('browser snapshots', () => {
  const line = (i: number, offscreen = false) => `[e${i}] button "Button number ${i}"${offscreen ? ' offscreen' : ''}`

  test('element lists keep on-screen elements first, in page order, within the budget', () => {
    const lines = [line(1, true), line(2), line(3, true), line(4)]
    expect(clipElements(lines.join('\n'))).toBe(lines.join('\n'))
    const clipped = clipElements(lines.join('\n'), line(2).length + line(4).length + line(1, true).length + 3)
    expect(clipped.split('\n')).toEqual([line(1, true), line(2), line(4), '[1 more elements not listed. Scroll to bring them on screen.]'])
  })

})

describe('tool and API failures', () => {
  test("a failed tool's step line says why, in one short line", () => {
    expect(failureLine('<tool_use_error>File does not exist.\n  Did you mean x?</tool_use_error>')).toBe('File does not exist. Did you mean x?')
    expect(failureLine([{ type: 'text', text: 'Request failed with status code 500' }])).toBe('Request failed with status code 500')
    expect(failureLine('')).toBeNull()
    expect(failureLine('x'.repeat(300))!.length).toBe(160)
  })

  test("an API error's status and message come out of the runtime's wording", () => {
    expect(apiErrorOf('API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}')).toEqual({ status: 500, message: 'Internal server error' })
    expect(apiErrorOf('API Error: 503 upstream connect error')).toEqual({ status: 503, message: 'upstream connect error' })
    expect(apiErrorOf('Something else')).toBeNull()
  })
})
