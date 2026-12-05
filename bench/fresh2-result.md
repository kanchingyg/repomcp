| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| ifixai | cli/fit | cli/fit | 25 | 50098 | 1051 | ok | 1051 | ok | real fail: [stderr] Usage: ifixai audit [OPTIONS] AGENT_URL Try 'ifixai |  |
| chalk | library/no | library/no | 0 | 211 | - | - | - | - | real - |  |
| postiz | app/no | app/no | 0 | 260 | - | - | - | - | real - |  |
| herdr | cli/fit | cli/fit | 0 | 222 | - | - | - | - | real - | exited 2: repomcp: Nothing to serve. Command-line tool, not installed yet.
hint: "herdr" i |
| bubbletea | library/no | unknown/no | 0 | 230 | - | - | - | - | real - |  |
| integuru | cli/fit | cli/fit | 2 | 3917 | 257 | ok | 257 | ok | real none |  |
| rapidoc | cli/fit | api/fit X | 644 | 29664 | 20251 | ok | 4389 | ok | real ok | count 644 outside 1-80 |
| openapi-typescript | cli/fit | api/fit X | 1015 | 924 | 13753 | ok | 2677 | ok | real ok | count 1015 outside 1-80 |
| rustmailer | app/no | cli/fit X | 0 | 1209 | - | - | - | - | real - |  |
| go-restful | library/no | unknown/no | 0 | 327 | - | - | - | - | real - |  |
| maxkb | app/no | app/no | 0 | 613 | - | - | - | - | real - |  |
| dsh-ig5 | mcp/fit | mcp/fit | 10 | 672 | 2395 | n/a | 2395 | n/a | real - |  |
| trendradar | mcp/fit | cli/fit X | 1 | 23416 | 259 | n/a | 259 | n/a | real - | count 1 outside 3-100 |
| rust-sdk | library/no | cli/fit X | 2 | 31211 | - | - | - | - | real - |  |
| whodb | cli/fit | cli/fit | 0 | 447 | - | - | - | - | real - | exited 2: repomcp: Nothing to serve. Command-line tool, not installed yet.
hint: cli ships |
| flask-appbuilder | library/no | unknown/no | 0 | 1121 | - | - | - | - | real - |  |
| nodejs-basics | library/no | api/fit X | 11 | 1186 | - | - | - | - | real - |  |
| mockoon | cli/fit | api/fit X | 4 | 2175 | 372 | ok | 372 | ok | real ok |  |
| hyscribe | app/no | cli/fit X | 0 | 678 | - | - | - | - | real - |  |
| gofr | library/no | api/fit X | 5 | 476 | - | - | - | - | real - |  |

verdict 55% (bar 90%) | sanity 44% (90%) | smoke default 71% / 8k 71% (75%) | leaks 0 (0) | real-command smoke 43% (3/7, reported only) | median inspect 924ms (<1000) | 8k fit 78% (100%) | median tokens default 372, 8k 372
PROMISING: NO
