#!/usr/bin/env bash
# fresh3 selection rule, written and committed before any candidate was looked at.
# For each topic in (cli, openapi, mcp-server, rest-api, api) and language in (Python, JavaScript, TypeScript, Rust, Go):
#   GitHub search "topic:T language:L stars:>300 pushed:>=2026-06-01 archived:false fork:false", sorted by stars desc.
#   Take the 7th result (index 6); if it is already in bench/corpus.json, was picked for an earlier combination,
#   or is larger than 200000 KB, take the next one. 25 repos. No other human choice.
set -euo pipefail
cd "$(dirname "$0")"
used=" $(grep -o '"repo": *"[^"]*"' corpus.json | cut -d'"' -f4 | tr 'A-Z' 'a-z' | tr '\n' ' ')"
for t in cli openapi mcp-server rest-api api; do
  for l in Python JavaScript TypeScript Rust Go; do
    gh api -X GET search/repositories -f q="topic:$t language:$l stars:>300 pushed:>=2026-06-01 archived:false fork:false" -f sort=stars -f per_page=30 --jq '.items[] | "\(.full_name) \(.size) \(.stargazers_count)"' > /tmp/fresh3-$t-$l.txt
    n=0
    while read -r name size stars; do
      n=$((n+1)); [ $n -lt 7 ] && continue
      lc=$(echo "$name" | tr 'A-Z' 'a-z')
      case "$used" in *" $lc "*) continue;; esac
      [ "$size" -gt 200000 ] && continue
      used="$used$lc "; echo "$t $l $name $stars"; break
    done < /tmp/fresh3-$t-$l.txt
  done
done
