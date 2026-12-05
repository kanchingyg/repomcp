| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| psb-status | library/no | unknown/no | 0 | 198 | - | - | - | - | real - |  |
| outbound-link-checker | cli/fit | cli/fit | 1 | 203 | 205 | ok | 205 | ok | real fail: [stderr] panic: Missing domain parameter goroutine 1 [runni |  |
| ida-reach | library/no | unknown/no | 0 | 174 | - | - | - | - | real - |  |
| rollbar-deploy-action | library/no | unknown/no | 0 | 169 | - | - | - | - | real - |  |
| web3astral | cli/fit | cli/fit | 6 | 168 | 145 | n/a | 145 | n/a | real none |  |
| mpo | cli/fit | cli/fit | 2 | 243 | 256 | fail: Error: cli_mpo2img: missing required argument(s): mpofile. See the tool's inputS | 256 | fail: Error: cli_mpo2img: missing required argument(s): mpofile. See the tool's inputS | real none |  |
| reachability-checker | cli/fit | cli/fit | 1 | 295 | 356 | ok (readme args) | 356 | ok | real fail: [stderr] Error: [Errno 2] No such file or directory: 'invent |  |
| uptime-monitor | cli/fit | cli/fit | 1 | 278 | 221 | ok | 221 | ok | real fail: uptime-monitor <url...> [--json] [--warn-days <n>] Check a  |  |
| openclaw-bridge | library/no | unknown/no | 0 | 276 | - | - | - | - | real - |  |
| gittools | cli/fit | cli/fit | 3 | 252 | 153 | no-tool | 153 | no-tool | real none |  |

verdict 100% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 100% (90%) | smoke default 60% / 8k 60% (75%) | leaks 0 (0) | real-command smoke 0% (0/6, reported only) | median inspect 243ms (<1000) | 8k fit 100% (100%) | median tokens default 221, 8k 221
PROMISING: NO
