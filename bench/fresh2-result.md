| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| ifixai | cli/fit | cli/fit | 11 | 10266 | 697 | ok | 697 | ok | real fail: [stderr] Usage: ifixai audit [OPTIONS] AGENT_URL Try 'ifixai |  |
| chalk | library/no | library/no | 0 | 194 | - | - | - | - | real - |  |
| postiz | app/no | app/no | 0 | 295 | - | - | - | - | real - |  |
| herdr | cli/fit | cli/no X | 0 | 892 | - | - | - | - | real - | exited 2: the repo's build code), or install it yourself: cargo install --path . Not insta |
| bubbletea | library/no | unknown/no | 0 | 168 | - | - | - | - | real - |  |
| integuru | cli/fit | cli/fit | 2 | 15313 | 257 | ok | 257 | ok | real none |  |
| rapidoc | cli/fit | cli/fit | 15 | 10151 | 974 | ok | 974 | ok | real none |  |
| openapi-typescript | cli/fit | cli/fit | 2 | 1420 | 850 | ok | 850 | ok | real fail: [stderr] file:///tmp/repomcp-bench-cache/openapi-ts__openapi |  |
| rustmailer | app/no | cli/no | 0 | 327 | - | - | - | - | real - |  |
| go-restful | library/no | unknown/no | 0 | 197 | - | - | - | - | real - |  |
| maxkb | app/no | app/no | 0 | 428 | - | - | - | - | real - |  |
| dsh-ig5 | already-mcp/no | already-mcp/no | 0 | 2213 | - | - | - | - | real - |  |
| trendradar | already-mcp/no | already-mcp/no | 0 | 498 | - | - | - | - | real - |  |
| rust-sdk | library/no | already-mcp/no | 0 | 263 | - | - | - | - | real - |  |
| whodb | cli/fit | cli/fit | 146 | 10293 | 10828 | ok | 5461 | ok | real fail: [stderr] ⚠️ WARNING: OS keyring not available. Saving da | count 146 outside 1-80 |
| flask-appbuilder | library/no | unknown/no | 0 | 466 | - | - | - | - | real - |  |
| nodejs-basics | library/no | unknown/no | 0 | 242 | - | - | - | - | real - |  |
| mockoon | cli/fit | cli/fit | 7 | 1621 | 296 | ok | 296 | ok | real fail: [stderr] › Error: The following error occurred: › Mis |  |
| hyscribe | app/no | unknown/no | 0 | 684 | - | - | - | - | real - |  |
| gofr | library/no | unknown/no | 0 | 385 | - | - | - | - | real - |  |

verdict 95% (bar 90%) | ambiguous 0/20 (0 correct) = 0% (must stay under 20%) | sanity 71% (90%) | smoke default 86% / 8k 86% (75%) | leaks 0 (0) | real-command smoke 0% (0/7, reported only) | median inspect 498ms (<1000) | 8k fit 86% (100%) | median tokens default 697, 8k 697
PROMISING: NO
