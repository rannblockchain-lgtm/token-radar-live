# Token Radar (live)

A live ranking of pre-token DeFi protocols by **implied value** and
**launch readiness**, computed entirely in your browser from DefiLlama's
public protocol index.

**Live page:** https://rannblockchain-lgtm.github.io/token-radar-live/

## What it does

On load, the page fetches `https://api.llama.fi/protocols` (the only
endpoint it contacts), then:

1. Filters to **pre-token protocols**: no token symbol, market cap or
   CoinGecko id on record; wrapped/staked/bridged/exchange products and
   versioned re-listings excluded; TVL at or above a $50M floor.
2. Scores each one with an implied-value model:
   `implied = TVL x 0.30 x size x growth x maturity x breadth`, where size
   is TVL^0.80 (sublinear), growth uses 7-day TVL change (falls count
   1.2x against rises at 0.9x, with breakout/outflow multipliers),
   maturity saturates with age since first listing, and breadth rewards
   multi-chain presence up to +40%.
3. Computes a derived **launch readiness** score (0-100: 40% age with no
   token, 30% 7-day momentum, 20% chain breadth, 10% scale). Readiness
   never changes implied value or rank; sort by it to see ripeness
   instead of size.
4. Renders the ranked board with a Top 10 strip, search/category/chain
   filters, sortable columns, a live-token tab for protocols that already
   trade, and a per-protocol detail view with the worked equation and an
   8-step farm plan (capital, gas, setup time, hold period, exit trigger).

Use **Refresh data** to re-fetch; the header stamps when the data was
fetched. No wallet connection, no transactions, no tracking, no build
step — three static files (`index.html`, `app.css`, `app.js`).

## Data source

[DefiLlama](https://defillama.com) public API. "No token" means no token
on record at DefiLlama, never proof there is none. Figures move with the
market; the board is a snapshot of the moment you loaded it.

## Disclaimer

Research tool, not financial advice. Implied value is a model output, not
a prediction that a token will launch or what it would be worth. Verify
each protocol on its own site before acting; never pay a fee to claim
anything.

## Licence

MIT — see [LICENSE](LICENSE).
