// Lets `bun test` import the renderer's rune modules (*.svelte.ts) as the app's build does: the
// TypeScript is stripped, then Svelte compiles the runes ($state, $derived) for the client.
import { plugin } from 'bun'
import { readFileSync } from 'node:fs'
import { compileModule } from 'svelte/compiler'

const ts = new Bun.Transpiler({ loader: 'ts', trimUnusedImports: false })

plugin({
  name: 'svelte-modules',
  setup(build) {
    build.onLoad({ filter: /\.svelte\.ts$/ }, ({ path }) => {
      const js = ts.transformSync(readFileSync(path, 'utf8'))
      const { js: out } = compileModule(js, { filename: path, generate: 'client', dev: false })
      return { contents: out.code, loader: 'js' }
    })
  }
})
