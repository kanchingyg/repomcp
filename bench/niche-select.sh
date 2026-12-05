#!/usr/bin/env bash
# niche selection rule, written and committed before any candidate was looked at.
# For each (keyword, language) pair below:
#   GitHub search "KEYWORD in:name,description language:L size:<200 stars:>10 pushed:>=2026-01-01 archived:false fork:false",
#   sorted by stars desc. Take the 3rd result (index 2); skip repos already in bench/corpus.json, repos already picked,
#   and repos with more than 20 files in a shallow clone. No other human choice.
set -euo pipefail
cd "$(dirname "$0")"
used=" $(grep -o '"repo": *"[^"]*"' corpus.json | cut -d'"' -f4 | tr 'A-Z' 'a-z' | tr '\n' ' ')"
pairs=("status checker|Python" "check status|Shell" "uptime check|JavaScript" "checker|Go" "tasks|Makefile" "recipes|Just" "script utility|Python" "notify|Shell" "monitor|JavaScript" "cli utility|Go")
for p in "${pairs[@]}"; do
  k=${p%|*}; l=${p#*|}
  gh api -X GET search/repositories -f q="$k in:name,description language:$l size:<200 stars:>10 pushed:>=2026-01-01 archived:false fork:false" -f sort=stars -f per_page=30 --jq '.items[] | "\(.full_name) \(.default_branch)"' > /tmp/niche.txt
  n=0
  while read -r name br; do
    n=$((n+1)); [ $n -lt 3 ] && continue
    lc=$(echo "$name" | tr 'A-Z' 'a-z')
    case "$used" in *" $lc "*) continue;; esac
    d=$(mktemp -d); git clone -q --depth 1 "https://github.com/$name.git" "$d" 2>/dev/null || { rm -rf "$d"; continue; }
    files=$(git -C "$d" ls-files | wc -l); sha=$(git -C "$d" rev-parse HEAD); rm -rf "$d"
    [ "$files" -gt 20 ] && continue
    used="$used$lc "; echo "$k|$l $name $sha $files"; break
  done < /tmp/niche.txt
done
# Amendment (before any repo was cloned or read; the API tree endpoint is blocked in this sandbox): file count and sha come from a shallow git clone.
