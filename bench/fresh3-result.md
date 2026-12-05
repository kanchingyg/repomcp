| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| moneyprinterv2 | app/no | cli/no | 0 | 215 | - | - | - | - | real - |  |
| ava | cli/fit | cli/fit | 4 | 870 | 238 | ok | 238 | ok | real none |  |
| ink | library/no | app/no | 0 | 268 | - | - | - | - | real - |  |
| yazi | app/no | cli/fit X | 11 | 285 | - | - | - | - | real - |  |
| gitleaks | cli/fit | cli/fit | 5 | 864 | 984 | ok | 984 | ok | real none |  |
| mcpo | cli/fit | cli/fit | 2 | 476 | 227 | ok | 227 | ok | real none |  |
| swagger-parser | library/no | library/no | 0 | 168 | - | - | - | - | real - |  |
| typia | library/no | app/no | 0 | 475 | - | - | - | - | real - |  |
| bichon | app/no | cli/fit X | 1 | 412 | - | - | - | - | real - |  |
| prest | app/no | app/no | 0 | 276 | - | - | - | - | real - |  |
| douyin-api | api/fit | cli/ambiguous | 0 | 10400 | - | - | - | - | real - |  |
| brightdata-mcp | already-mcp/no | already-mcp/no | 0 | 237 | - | - | - | - | real - |  |
| chrome-devtools-mcp | already-mcp/no | already-mcp/no | 0 | 221 | - | - | - | - | real - |  |
| webclaw | cli/fit | mcp/ambiguous | 0 | 506 | - | - | - | - | real - |  |
| radar | app/no | already-mcp/no | 0 | 1366 | - | - | - | - | real - |  |
| drf-yasg | library/no | library/no | 0 | 218 | - | - | - | - | real - |  |
| swagger-client | library/no | library/no | 0 | 292 | - | - | - | - | real - |  |
| express-rate-limit | library/no | library/no | 0 | 174 | - | - | - | - | real - |  |
| aw-server-rust | api/fit | cli/fit X | 10 | 322 | 1208 | fail: aw-server 0.14.0 | 1208 | fail: aw-server 0.14.0 | real - |  |
| posting | app/no | library/no | 0 | 249 | - | - | - | - | real - |  |
| flaresolverr | api/fit | api/fit | 4 | 162 | 458 | ok | 458 | ok | real - |  |
| apihub | api/fit | api/fit | 168 | 280 | 4635 | ok | 4635 | ok | real - |  |
| maxun | app/no | library/no | 0 | 278 | - | - | - | - | real - |  |
| svix | api/fit | api/fit | 44 | 365 | 4157 | ok | 4157 | ok | real - |  |
| go-swagger | cli/fit | cli/fit | 21 | 1641 | 583 | ok | 583 | ok | real fail: [stderr] the required arguments `{old spec}` and `{new spec} |  |

verdict 88% (bar 90%) | ambiguous 2/25 (2 correct) = 8% (must stay under 20%) | sanity 100% (90%) | smoke default 88% / 8k 88% (75%) | leaks 0 (0) | real-command smoke 0% (0/4, reported only) | median inspect 285ms (<1000) | 8k fit 100% (100%) | median tokens default 984, 8k 984
PROMISING: NO
