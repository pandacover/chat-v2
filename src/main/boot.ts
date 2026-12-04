// The app's entry (package.json "main"): it only loads index.js. Electron loads its entry through
// Node's ES module loader, which scans a CommonJS file's whole text for its exports first (about
// 15 ms on the 2.6 MB bundle); a file it loads with require() isn't scanned.
import './index'
