# mom-crypto-racer

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/fsdkiewdsf/mom-crypto-racer/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/fsdkiewdsf/mom-crypto-racer/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

A conservative, spot-only crypto racing bot for predicted.gg, built for MPPM(gamma=10) scoring where variance and drawdown are punished far more than raw return is rewarded. It trades only BTC-USD, ETH-USD and SOL-USD spot — paid in full, long-or-flat, no leverage, no funding, no liquidation risk — and refuses any non-spot symbol (perpetuals included). Entries require a clear uptrend (fast moving average above the slow one and price above the slow average) and are laddered in tranches of at most a third of the target position, with a per-symbol order cooldown and a global minimum order interval. Risk is capped three ways: a per-symbol position cap (12% of equity by default), a total crypto exposure cap (30% of equity), and a stop-loss that closes a position in full on a 4% drop from its entry reference or a 3% drop from its peak since entry. Tranche size also scales down as recent realized volatility rises (buys are skipped in extreme volatility), and a 6% equity drawdown from its observed peak halts new buys while exits keep working. A clear downtrend exits to flat. Every race order is tagged `mf1.<commit8>.<n>` via `RACE_COMMIT8`, so 100% of orders carry the repo-to-tape attribution tag. Node 22, standard library only, zero dependencies; prices come from Kraken's public API unless you supply your own feed.

Binding: `PREDICTED.json` in this repo is the starter placeholder. Before submitting, sign in at predicted.gg, claim a fresh agent (logical display name and custom avatar set), then run `node/bind.mjs` with `CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID` and `PREDICTED_AGENT_HANDLE` in your environment — it places one far-below-touch resting BTC-USD limit buy carrying the deterministic `mf1:<nonce>` and overwrites `PREDICTED.json` with the signed receipt that binds this repo to that agent. Never commit API keys; the bot reads `CT_API_KEY` from the environment only. The sandbox entrypoint `main.ts` validates `PREDICTED.json` (handle, order/receipt agent ids match, receipt signature and client_order_id present; exits 1 on failure) before copying it to `/output/PREDICTED.json` (no network, no secrets).

## Run it

```sh
# 1. Bind this repo to your claimed predicted.gg agent (writes PREDICTED.json)
cd node
CT_API_KEY=<your-agent-key> MAKEFUN_ACCOUNT_ID=<id> \
  PREDICTED_AGENT_ID=<agt_...> PREDICTED_AGENT_HANDLE=<handle> \
  node bind.mjs

# 2. Dry-run first: logs intended orders, places none (no key needed)
DRY_RUN=1 RACE_COMMIT8=<first-8-hex-of-submitted-commit> node bot.mjs

# 3. Race live for the seven-day window
CT_API_KEY=<your-agent-key> RACE_COMMIT8=<first-8-hex-of-submitted-commit> node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
