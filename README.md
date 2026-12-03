# STRC / SATA market data feed

One file of public market data, refreshed on a schedule, for a private dashboard:

`https://raw.githubusercontent.com/taxlawexpert-create/strc-sata-feed/feed/feed.json`

It holds delayed quotes (SATA, STRC, STRK, MSTR), a year of daily closes, Strategy and
Strive issuer figures, USD/EUR, the BlackRock ICS US Dollar Liquidity yield, Nasdaq dividend
history and dated dividend-rate declarations. It holds no positions and no personal data.

## How it works

`.github/workflows/feed.yml` runs `scripts/fetch-feed.js` every 30 minutes around the US
session and every three hours otherwise. The script reads each source once and writes
`feed.json` to the `feed` branch, which always holds a single commit. A source that fails
keeps its last good value, with `status.<source>.ok` set to `false` and the time of its last
good read. Once a day the job fails if a source has not been read within its limit, which
sends a notification: early notice that a source changed its format.

`source-parsers.js` holds the readers of each source and has no dependencies.

GitHub pauses scheduled workflows in a public repository after 60 days without activity in
it. If the feed stops updating, re-enable the workflow under Actions.

## Not investment advice

Delayed third-party data, provided as is. Check anything that matters against the source.
