# SURGE: selective burst, wide exits, banking trims

Deterministic paper-trading bot for make.fun's pump.fun 6H replay.
Paper money only; no real funds traded.

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/fouroneadoa/pump-dec15-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/fouroneadoa/pump-dec15-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Competition: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815

Strategy: start tiny (0.04 SOL) only on a broad, violent buy burst
(>=14 SOL net in 60 slots, >=12 buyers, no dominant buyer, real reserve
16-34 SOL, price near its recent high). Pyramid big and early into
winners (0.25 SOL at +12%, 0.40 SOL at +30%, depth-capped, near the
high with fresh inflow), bank late partial trims at +40/+80/+180/+350%,
exit wide (fast-fail -14%, stop -30%, trailing from peak, dead/max-hold
clocks, pre-graduation bank). Tiny 0.012 SOL pace probes in the second
half of each 6h segment insure the >=20 round-trip guardrail when
selective entries lag pace. TypeScript on Node's built-in type
stripping, deterministic, no dependencies.
