| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| psb-status | library/no | unknown/no | 0 | 280 | - | - | - | - | real - |  |
| outbound-link-checker | cli/fit | cli/fit | 1 | 143 | 205 | ok | 205 | ok | real fail: [stderr] panic: Missing domain parameter goroutine 1 [runni |  |
| ida-reach | library/no | unknown/no | 0 | 215 | - | - | - | - | real - |  |
| rollbar-deploy-action | library/no | unknown/no | 0 | 339 | - | - | - | - | real - |  |
| web3astral | library/no | cli/fit X | 6 | 186 | - | - | - | - | real - |  |
| mpo | cli/fit | cli/fit | 1 | 145 | 173 | fail: Error: cli_mpo2img: missing required argument(s): mpofile. See the tool's inputS | 173 | fail: Error: cli_mpo2img: missing required argument(s): mpofile. See the tool's inputS | real none |  |
| reachability-checker | cli/fit | cli/no X | 0 | 133 | - | - | - | - | real - | exited 2: line script (parses arguments with argparse). Rerun with --install: repomcp then |
| uptime-monitor | cli/fit | cli/fit | 1 | 199 | 221 | ok | 221 | ok | real fail: uptime-monitor <url...> [--json] [--warn-days <n>] Check a  |  |
| openclaw-bridge | library/no | unknown/no | 0 | 132 | - | - | - | - | real - |  |
| gittools | cli/fit | unknown/no X | 0 | 340 | - | - | - | - | real - | exited 2: o declared CLI, no HTTP routes). Weak candidate, not served: cli Finder/gitfinde |

verdict 70% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 60% (90%) | smoke default 40% / 8k 40% (75%) | leaks 0 (0) | real-command smoke 0% (0/5, reported only) | median inspect 199ms (<1000) | 8k fit 60% (100%) | median tokens default 173, 8k 173
PROMISING: NO
