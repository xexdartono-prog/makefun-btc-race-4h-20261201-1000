# BTC scalp race bot — btc-race-4h-20261201-1000

[![make.fun bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/xexdartono-prog/makefun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/xexdartono-prog/makefun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A deterministic TypeScript bot for the make.fun BTC scalp race on 1-minute
cbBTC bars. It speaks the bars-replay protocol: one hello line, one
batch per closed bar, and one reply with orders per batch.

The strategy trades pullbacks inside an uptrend and fresh breakouts,
exits on a target, a stop, a trailing give-back or a trend break, and
adds small pacing round trips early in a window so a short race still
reaches the minimum trade count. It uses only the Node standard
library, reads no clock and no files, and produces the same orders on
every run over the same bars.

Entry: `main.ts` (Node 22). License: MIT.
