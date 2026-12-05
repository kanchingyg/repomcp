| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| resticker | app/no | unknown/no | 0 | 456 | - | - | - | - | real - |  |
| youtube-comment-downloader | cli/fit | cli/fit | 2 | 505 | 229 | ok | 229 | ok | real none |  |
| carbon-obfuscator | cli/fit | cli/no X | 0 | 576 | - | - | - | - | real - | exited 2: a menu or prompts that need a person. A tool call has no terminal and stdin is c |
| go-shellwords | library/no | unknown/no | 0 | 245 | - | - | - | - | real - |  |
| ics-pa | app/no | cli/fit X | 5 | 231 | - | - | - | - | real - |  |
| laravel-form-builder | app/no | library/no | 0 | 227 | - | - | - | - | real - |  |
| claude-watermark-cleaner | cli/fit | cli/fit | 2 | 344 | 238 | ok | 238 | ok | real none |  |
| kiss-worker | api/fit | cli/ambiguous | 0 | 273 | - | - | - | - | real - |  |
| amazon-music | cli/fit | cli/no X | 0 | 593 | - | - | - | - | real - | exited 2: arguments with argparse). Force it with --surface cli. Weak candidate, not serve |
| mocha-jenkins-reporter | library/no | library/no | 0 | 210 | - | - | - | - | real - |  |

verdict 70% (bar 90%) | ambiguous 1/10 (1 correct) = 10% (must stay under 20%) | sanity 50% (90%) | smoke default 50% / 8k 50% (75%) | leaks 0 (0) | real-command smoke 0% (0/4, reported only) | median inspect 344ms (<1000) | 8k fit 50% (100%) | median tokens default 229, 8k 229
PROMISING: NO
