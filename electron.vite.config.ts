import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import tailwindcss from '@tailwindcss/vite'

const shared = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  // Every package is a devDependency, so it is bundled into out/. (A package under
  // "dependencies" is left external and copied in whole: effect alone was 41 MB of app.asar.)
  main: {
    resolve: { alias: shared },
    // A property read whose value is unused is dropped. Effect's Schema left `globalThis.FormData;`
    // at the top level, and reading it loads Node's fetch (undici) while the app starts: about a
    // third of the time the main bundle took to run, for nothing used before the first request.
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts'), boot: resolve(__dirname, 'src/main/boot.ts') },
        treeshake: { propertyReadSideEffects: false }
      }
    }
  },
  preload: {
    resolve: { alias: shared },
    build: {
      rollupOptions: {
        // The computer-use overlay (src/main/computer) gets its own, much smaller bridge.
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          computer: resolve(__dirname, 'src/preload/computer.ts'),
          // The video worker's (main/video.ts): it can only read the video it is given.
          video: resolve(__dirname, 'src/preload/video.ts')
        },
        // Sandboxed preloads must be a single CommonJS file.
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    resolve: { alias: { ...shared, '@': resolve(__dirname, 'src/renderer/src') } },
    plugins: [svelte(), tailwindcss()],
    build: {
      // electron-vite leaves the renderer unminified by default: 740 KB of script to parse at startup.
      minify: true,
      rollupOptions: {
        // The computer-use overlay is a page of its own.
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          'computer-overlay': resolve(__dirname, 'src/renderer/computer-overlay.html'),
          // The video worker: frames decoded with WebCodecs, in a hidden view (main/video.ts).
          'video-worker': resolve(__dirname, 'src/renderer/video-worker.html')
        }
      }
    }
  }
})
