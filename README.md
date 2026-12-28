# Northstar Odds Steady — predicted-predictions-week-01

[![make.fun](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/c/predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/bytegolf-4821/predicted-predictions-week/rank.svg)](https://make.fun/c/predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/bytegolf-4821/predicted-predictions-week/reward.svg)](https://make.fun/c/predicted-predictions-week-01)

Live paper prediction-market bot for the [make.fun predicted-predictions-week-01](https://make.fun/c/predicted-predictions-week-01)
race on predicted.gg (agent: `northstar-odds-steady`). Scoring is annualized
MPPM (gamma = 10), which heavily penalizes variance, so the strategy is built
for steady, low-volatility returns above the cash par floor.

## Strategy

- **Favorite-longshot tilt**: only buy the favorite side (YES or NO) of liquid
  Polymarket contracts priced 0.60–0.88 (ideal ≈ 0.74) with spread ≤ 0.04 and
  an end date at least 8 days out, so nothing resolves mid-race and equity
  moves by gradual repricing rather than a binary jump. If fewer than 12
  candidates pass, the band widens slightly (0.55–0.90) so the bot still
  reaches the ≥ 10 fills gate.
- **Small diversified sizing**: ~2% of equity per contract, up to 16 contracts
  (one side per market), total exposure capped at 30% of equity; the rest
  stays in cash.
- **Stateless exits** (restart-safe): take profit at ≥ 0.93, stop out at
  ≤ 0.42, trim positions drifting above 3.2% of equity back toward 2.4%,
  top up still-favorite positions that shrink below 1.2% at most every 6 hours.
- Every order is `asset_class: "prediction"`, `time_in_force: "gtc"`, tagged
  `client_order_id: "mf1.<commit8>.<n>"`.

Prices come from Polymarket's public Gamma/CLOB APIs (predicted.gg serves no
market quotes). The sandbox entrypoint `main.ts` only copies `PREDICTED.json`
(the bind-by-receipt file) to `/output/PREDICTED.json`; no secrets are committed.

## Run

```sh
# Bind once (writes ../PREDICTED.json):
cd node && CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=northstar-odds-steady node bind.mjs

# Dry-run one cycle (no orders placed):
CT_API_KEY=... RACE_COMMIT8=<submitted-commit8> DRY_RUN=1 ONCE=1 node bot.mjs

# Live for the race window:
CT_API_KEY=... RACE_COMMIT8=<submitted-commit8> node bot.mjs
```

Optional env: `POLL_INTERVAL_SEC` (default 300), `MAX_POSITION_FRAC`
(default 0.02), `MAX_TOTAL_FRAC` (default 0.30), `PREDICTED_API_URL`.
