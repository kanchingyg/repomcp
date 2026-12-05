| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| tokentap | app/no | cli/fit X | 6 | 2169 | - | - | - | - | real - |  |
| codex-intel-converter | cli/fit | cli/fit | 1 | 193 | 132 | no-tool | 132 | no-tool | real none |  |
| proxyscraper | cli/fit | cli/fit | 2 | 171 | 233 | ok | 233 | ok | real none |  |
| response-ready-notifier | app/no | unknown/no | 0 | 195 | - | - | - | - | real - |  |
| fusion360-exporter | app/no | unknown/no | 0 | 169 | - | - | - | - | real - |  |
| tor-relay-scanner-go | cli/fit | unknown/no X | 0 | 149 | - | - | - | - | real - | exited 2: ve. No machine interface found (no OpenAPI spec, no declared CLI, no HTTP routes |
| freedreno-turnip-ci | app/no | unknown/no | 0 | 162 | - | - | - | - | real - |  |
| to-title-case | library/no | library/no | 0 | 138 | - | - | - | - | real - |  |
| claude-skill-scrapling | app/no | unknown/no | 0 | 221 | - | - | - | - | real - |  |
| portainer-ce-without-annoying | app/no | unknown/no | 0 | 143 | - | - | - | - | real - |  |

verdict 80% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 67% (90%) | smoke default 33% / 8k 33% (75%) | leaks 0 (0) | real-command smoke 0% (0/3, reported only) | median inspect 171ms (<1000) | 8k fit 67% (100%) | median tokens default 132, 8k 132
PROMISING: NO
