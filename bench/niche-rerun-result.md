| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| psb-status | library/no | unknown/no | 0 | 333 | - | - | - | - | real - |  |
| outbound-link-checker | cli/fit | cli/fit | 1 | 505 | 205 | ok | 205 | ok | real fail: [stderr] panic: Missing domain parameter goroutine 1 [runni |  |
| ida-reach | library/no | unknown/no | 0 | 474 | - | - | - | - | real - |  |
| rollbar-deploy-action | library/no | unknown/no | 0 | 372 | - | - | - | - | real - |  |
| web3astral | cli/fit | cli/fit | 6 | 421 | 145 | n/a | 145 | n/a | real none |  |
| mpo | cli/fit | cli/fit | 2 | 584 | 256 | fail: Error: cli_mpo2img: missing required argument(s): mpofile. See the tool's inputS | 256 | fail: Error: cli_mpo2img: missing required argument(s): mpofile. See the tool's inputS | real none |  |
| reachability-checker | cli/fit | cli/fit | 1 | 221 | 280 | fail: Error: cli_reachability_checker: missing required argument(s): inventory. See th | 280 | fail: Error: cli_reachability_checker: missing required argument(s): inventory. See th | real none |  |
| uptime-monitor | cli/fit | cli/fit | 1 | 456 | 221 | ok | 221 | ok | real fail: uptime-monitor <url...> [--json] [--warn-days <n>] Check a  |  |
| openclaw-bridge | library/no | unknown/no | 0 | 649 | - | - | - | - | real - |  |
| gittools | cli/fit | cli/fit | 3 | 331 | 153 | no-tool | 153 | no-tool | real none |  |

verdict 100% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 100% (90%) | smoke default 40% / 8k 40% (75%) | leaks 0 (0) | real-command smoke 0% (0/6, reported only) | median inspect 456ms (<1000) | 8k fit 100% (100%) | median tokens default 221, 8k 221
PROMISING: NO
