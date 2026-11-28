#!/bin/sh
# sh site/checks/lh.sh <url> <outDir> <label>: Lighthouse (mobile and desktop) in headless Chrome; prints the scores
# and every audit that didn't pass.
URL="$1"; OUT="$2"; LABEL="$3"
mkdir -p "$OUT"
export CHROME_PATH="${CHROME_PATH:-/c/Program Files/Google/Chrome/Application/chrome.exe}"
for MODE in ${MODES:-mobile desktop}; do
  EXTRA=""
  [ "$MODE" = desktop ] && EXTRA="--preset=desktop"
  bunx lighthouse@12 "$URL" $EXTRA --quiet --chrome-flags="--headless=new --no-first-run" \
    --output=json --output=html --output-path="$OUT/$LABEL-$MODE" >/dev/null 2>&1
  node -e "
    const r = require(process.argv[1]);
    const c = r.categories;
    console.log('== $LABEL $MODE:', Object.values(c).map(x => x.title + ' ' + Math.round(x.score * 100)).join(' | '));
    const m = r.audits;
    console.log('   LCP', m['largest-contentful-paint'].displayValue, '· CLS', m['cumulative-layout-shift'].displayValue, '· TBT', m['total-blocking-time'].displayValue, '· FCP', m['first-contentful-paint'].displayValue, '· weight', m['total-byte-weight'].displayValue);
    for (const cat of Object.values(c)) for (const ref of cat.auditRefs) {
      const a = m[ref.id];
      if (a.score !== null && a.score < 0.9 && a.scoreDisplayMode !== 'informative' && a.scoreDisplayMode !== 'manual' && a.scoreDisplayMode !== 'notApplicable')
        console.log('   -', cat.title + ':', a.id, '(' + (a.displayValue || a.score) + ')', a.title);
    }
  " "$OUT/$LABEL-$MODE.report.json"
done
