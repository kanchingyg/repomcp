| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| mitool | cli/no | cli/no | 0 | 189 | - | - | - | - | real - |  |
| macadmin-scripts | cli/fit | cli/fit | 2 | 237 | 134 | no-tool | 134 | no-tool | real none |  |
| yoctocolors | library/no | library/no | 0 | 208 | - | - | - | - | real - |  |
| jupiter-swap-api-client | library/no | unknown/no | 0 | 162 | - | - | - | - | real - |  |
| ytcast | cli/fit | cli/fit | 2 | 172 | 186 | ok | 186 | ok | real none |  |
| shred-sh | cli/fit | cli/fit | 2 | 270 | 131 | no-tool | 131 | no-tool | real none |  |
| utm | library/no | cli/fit X | 3 | 417 | - | - | - | - | real - |  |
| kubetail | cli/fit | cli/fit | 3 | 201 | 470 | ok (readme args) | 470 | ok | real fail: [stderr] kubectl is not installed [exit 1] |  |
| me-cleaner | cli/fit | cli/fit | 2 | 305 | 771 | ok | 771 | ok | real none |  |
| why-is-node-running | cli/fit | cli/fit | 2 | 297 | 2842 | ok (readme args) | 2842 | ok | real ok |  |

verdict 90% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 100% (90%) | smoke default 67% / 8k 67% (75%) | leaks 0 (0) | real-command smoke 17% (1/6, reported only) | median inspect 237ms (<1000) | 8k fit 100% (100%) | median tokens default 470, 8k 470
PROMISING: NO
