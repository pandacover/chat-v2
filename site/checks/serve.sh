#!/bin/sh
# sh site/checks/serve.sh <site dir>: (re)starts vite preview of the site's build on port 4317. vite preview keeps
# the old index.html after a rebuild, so always restart it.
pid=$(netstat -ano | grep ':4317 ' | grep LISTENING | awk '{print $5}' | head -1)
[ -n "$pid" ] && taskkill //PID $pid //F //T >/dev/null 2>&1
sleep 1
cd "$1" && (bunx vite preview --port 4317 --strictPort > "${TMPDIR:-/tmp}/tomo-site-preview.log" 2>&1 &)
sleep 4
