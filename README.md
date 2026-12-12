# Pump Sprint Runup Rider

[![Competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/nimonandang15/pump-sprint-runup-rider/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/nimonandang15/pump-sprint-runup-rider/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the [make.fun](https://make.fun) pump.fun replay: it
rents young bonding curves that have already run, and leaves patiently.

## Strategy

- Entry: curve 100–200 slots old, at least 10 trades from 5 distinct buyers,
  price at least 2.2x the curve's opening price, net flow at least 0.5 SOL,
  sell share at most 50%, creator bought at most 1 SOL and has not sold,
  real reserves at most 100 SOL. Ticket 0.3 SOL, capped by the harness's
  1%-of-reserve order limit.
- Exit: +200% take-profit, -60% wide stop (curve impact plus fees put every
  entry underwater first, so tight stops only donate), 450-slot max hold,
  120-slot stale-tape exit. No partial takes, no trailing stop, no spike or
  whale-sell exits: on the dev window those clipped the coins that pay.
- Late-window guardrail: if the replay is deep and fewer than 20 coins have
  been entered, the runup bar relaxes so the twenty-coin minimum still lands.

## Dev grade

grade-local on the kit's dev window: net +1.079 SOL, 45 round trips on 45
distinct mints, win rate 44.4%, max drawdown 9.1%.
