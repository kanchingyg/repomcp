| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| mitool | cli/fit | cli/no X | 0 | 1505 | - | - | - | - | real - | exited 2: cause nothing says they handle --help safely (asking for help could run them): i |
| macadmin-scripts | cli/fit | cli/fit | 3 | 738 | 134 | no-tool | 134 | no-tool | real none |  |
| yoctocolors | library/no | library/no | 0 | 400 | - | - | - | - | real - |  |
| jupiter-swap-api-client | library/no | unknown/no | 0 | 342 | - | - | - | - | real - |  |
| ytcast | cli/fit | cli/fit | 2 | 798 | 186 | ok | 186 | ok | real none |  |
| shred-sh | cli/fit | cli/fit | 2 | 517 | 131 | no-tool | 131 | no-tool | real none |  |
| utm | library/no | cli/fit X | 3 | 900 | - | - | - | - | real - |  |
| kubetail | cli/fit | cli/fit | 3 | 352 | 444 | ok | 444 | ok | real fail: [stderr] kubectl is not installed [exit 1] |  |
| me-cleaner | cli/fit | cli/fit | 2 | 756 | 771 | ok | 771 | ok | real none |  |
| why-is-node-running | cli/fit | cli/fit | 2 | 540 | 2805 | ok | 2805 | ok | real ok |  |

verdict 80% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 86% (90%) | smoke default 57% / 8k 57% (75%) | leaks 0 (0) | real-command smoke 14% (1/7, reported only) | median inspect 738ms (<1000) | 8k fit 86% (100%) | median tokens default 186, 8k 186
PROMISING: NO
