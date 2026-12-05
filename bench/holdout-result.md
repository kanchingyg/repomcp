| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| pokeapi | api/fit | api/fit | 102 | 372 | 7319 | ok | 7319 | ok | real - |  |
| twilio | api/fit | api/fit | 46 | 294 | 5039 | n/a | 5039 | n/a | real - |  |
| sentry | api/fit | api/fit | 294 | 499 | 20648 | ok | 4196 | ok | real - |  |
| notion-mcp | already-mcp/no | already-mcp/no | 0 | 390 | - | - | - | - | real - |  |
| mcp-everything | already-mcp/no | already-mcp/no | 0 | 210 | - | - | - | - | real - |  |
| mcp-git | already-mcp/no | already-mcp/no | 0 | 261 | - | - | - | - | real - |  |
| hyperfine | cli/fit | cli/fit | 3 | 1040 | 262 | ok | 262 | ok | real none |  |
| glow | cli/fit | cli/fit | 3 | 530 | 252 | ok | 252 | ok | real none |  |
| jq | cli/fit | cli/fit | 2 | 507 | 950 | ok | 950 | ok | real ok |  |
| flask | cli/fit | cli/fit | 5 | 1641 | 330 | ok | 330 | ok | real none |  |
| saas-starter | app/no | app/no | 0 | 265 | - | - | - | - | real - |  |

verdict 100% (bar 90%) | ambiguous 0/11 (0 correct) = 0% (must stay under 20%) | sanity 100% (90%) | smoke default 100% / 8k 100% (75%) | leaks 0 (0) | real-command smoke 25% (1/4, reported only) | median inspect 390ms (<1000) | 8k fit 100% (100%) | median tokens default 950, 8k 950
PROMISING: YES
