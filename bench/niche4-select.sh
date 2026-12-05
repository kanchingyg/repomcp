#!/usr/bin/env bash
# niche4 selection rule, written and committed before any candidate was looked at (and before the niche3-miss fixes were committed, 7ed1a7a).
# For each (keyword, language) pair below:
#   GitHub search "KEYWORD in:name,description language:L size:<200 stars:>5 pushed:>=2026-01-01 archived:false fork:false",
#   sorted by stars desc. Take the 2nd result (index 1) that is not already in bench/corpus.json, not already picked,
#   and has at most 20 files in a shallow clone. If a pair has no eligible result, take its first eligible result with stars:>1 (pass 2).
#   No other human choice. Pairs are different from the niche, niche2 and niche3 sets.. One repo per pair, 10 pairs, in this order.
set -euo pipefail
cd "$(dirname "$0")"
used=" $(grep -o '"repo": *"[^"]*"' corpus.json | cut -d'"' -f4 | tr 'A-Z' 'a-z' | tr '\n' ' ')"
pairs=("monitor|Python" "converter|Shell" "scraper|Go" "notifier|JavaScript" "exporter|Python" "checker|Go" "scheduler|Shell" "formatter|JavaScript" "fetcher|Python" "tracker|JavaScript")
for p in "${pairs[@]}"; do
  k=${p%|*}; l=${p#*|}
  for pass in 1 2; do
    skip=2; stars=5; [ $pass = 2 ] && { skip=1; stars=1; }
    gh api -X GET search/repositories -f q="$k in:name,description language:$l size:<200 stars:>$stars pushed:>=2026-01-01 archived:false fork:false" -f sort=stars -f per_page=30 --jq '.items[] | "\(.full_name) \(.default_branch)"' > /tmp/niche4.txt
    n=0; got=
    while read -r name br; do
      lc=$(echo "$name" | tr 'A-Z' 'a-z')
      case "$used" in *" $lc "*) continue;; esac
      d=$(mktemp -d); git clone -q --depth 1 "https://github.com/$name.git" "$d" 2>/dev/null || { rm -rf "$d"; continue; }
      files=$(git -C "$d" ls-files | wc -l); sha=$(git -C "$d" rev-parse HEAD); rm -rf "$d"
      [ "$files" -gt 20 ] && continue
      n=$((n+1)); [ $n -lt $skip ] && continue
      used="$used$lc "; echo "$k|$l $name $sha $files"; got=1; break
    done < /tmp/niche4.txt
    [ -n "$got" ] && break
  done
done
