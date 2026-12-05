| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| mitool | cli/fit | cli/no X | 0 | 932 | - | - | - | - | real - | exited 2: cause nothing says they handle --help safely (asking for help could run them): i |
| macadmin-scripts | cli/fit | cli/fit | 1 | 523 | 136 | no-tool | 136 | no-tool | real none |  |
| yoctocolors | library/no | library/no | 0 | 445 | - | - | - | - | real - |  |
| jupiter-swap-api-client | library/no | unknown/no | 0 | 297 | - | - | - | - | real - |  |
| ytcast | cli/fit | cli/fit | 2 | 400 | 186 | ok | 186 | ok | real none |  |
| shred-sh | cli/fit | cli/fit | 2 | 178 | 131 | no-tool | 131 | no-tool | real none |  |
| utm | library/no | cli/fit X | 3 | 564 | - | - | - | - | real - |  |
| kubetail | cli/fit | cli/fit | 3 | 178 | 444 | ok | 444 | ok | real fail: [stderr] kubectl is not installed [exit 1] |  |
| me-cleaner | cli/fit | cli/fit | 2 | 291 | 771 | ok | 771 | ok | real none |  |
| why-is-node-running | cli/fit | cli/fit | 2 | 328 | 2805 | ok | 2805 | ok | real ok |  |

verdict 80% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 86% (90%) | smoke default 57% / 8k 57% (75%) | leaks 0 (0) | real-command smoke 14% (1/7, reported only) | median inspect 400ms (<1000) | 8k fit 86% (100%) | median tokens default 186, 8k 186
PROMISING: NO
