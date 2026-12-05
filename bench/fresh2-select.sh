#!/usr/bin/env bash
# fresh2 selection rule, written and committed before any candidate was looked at.
# For each topic in (cli, openapi, mcp-server, rest-api) and language in (Python, JavaScript, TypeScript, Rust, Go):
#   GitHub search "topic:T language:L stars:>500 pushed:>=2026-01-01 archived:false fork:false", sorted by stars desc.
#   Take the 5th result (index 4); if it is already in bench/corpus.json, was picked for an earlier combination,
#   or is larger than 200000 KB, take the next one. 20 repos. No other human choice.
set -euo pipefail
cd "$(dirname "$0")"
used=" $(grep -o '"repo": "[^"]*"' corpus.json | cut -d'"' -f4 | tr 'A-Z' 'a-z' | tr '\n' ' ')"
for t in cli openapi mcp-server rest-api; do
  for l in Python JavaScript TypeScript Rust Go; do
    gh api -X GET search/repositories -f q="topic:$t language:$l stars:>500 pushed:>=2026-01-01 archived:false fork:false" -f sort=stars -f per_page=30 --jq '.items[] | "\(.full_name) \(.size) \(.stargazers_count)"' > /tmp/fresh2-$t-$l.txt
    n=0
    while read -r name size stars; do
      n=$((n+1)); [ $n -le 5 ] && [ $n -lt 5 ] && continue
      lc=$(echo "$name" | tr 'A-Z' 'a-z')
      case "$used" in *" $lc "*) continue;; esac
      [ "$size" -gt 200000 ] && continue
      used="$used$lc "; echo "$t $l $name $stars"; break
    done < /tmp/fresh2-$t-$l.txt
  done
done
