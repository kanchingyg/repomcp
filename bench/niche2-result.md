| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| mitool | cli/no | cli/no | 0 | 197 | - | - | - | - | real - |  |
| macadmin-scripts | cli/fit | cli/fit | 2 | 283 | 134 | no-tool | 134 | no-tool | real none |  |
| yoctocolors | library/no | library/no | 0 | 179 | - | - | - | - | real - |  |
| jupiter-swap-api-client | library/no | unknown/no | 0 | 186 | - | - | - | - | real - |  |
| ytcast | cli/fit | cli/fit | 2 | 225 | 186 | ok | 186 | ok | real none |  |
| shred-sh | cli/fit | cli/fit | 2 | 180 | 131 | no-tool | 131 | no-tool | real none |  |
| utm | library/no | cli/fit X | 3 | 534 | - | - | - | - | real - |  |
| kubetail | cli/fit | cli/fit | 3 | 176 | 470 | ok (readme args) | 470 | ok | real fail: [stderr] kubectl is not installed [exit 1] |  |
| me-cleaner | cli/fit | cli/fit | 2 | 297 | 771 | ok | 771 | ok | real none |  |
| why-is-node-running | cli/fit | cli/fit | 2 | 301 | 2842 | ok (readme args) | 2842 | ok | real ok |  |

verdict 90% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 100% (90%) | smoke default 67% / 8k 67% (75%) | leaks 0 (0) | real-command smoke 17% (1/6, reported only) | median inspect 225ms (<1000) | 8k fit 100% (100%) | median tokens default 470, 8k 470
PROMISING: NO
