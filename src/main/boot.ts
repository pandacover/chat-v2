// The app's entry (package.json "main"). Electron loads its entry through Node's ES module loader,
// which scans a CommonJS file's whole text for its exports first (about 20 ms on the 2.6 MB
// bundle), so this small file is the entry, and it loads the app's bundle with require(), which
// doesn't scan it.
//
// First, V8 is told to keep the bundle's compiled code on disk (Node's compile cache, in the system's
// temp folder), so a launch after the first doesn't parse and compile it again: about 35 ms sooner
// to the first window. The cache is keyed by the file's contents and V8's version.
//
// Plain require() and no imports: anything the bundler would add here (its helpers) would come
// from index.js, loaded before the cache is on.
;(require('node:module') as typeof import('node:module')).enableCompileCache?.()
require((require('node:path') as typeof import('node:path')).join(__dirname, 'index.js'))
