# Early-stop backtest

Generated 2026-12-15T22:32:01.498Z (read-only replay; no DB writes).

Before each text, evaluateHealth runs with only prior sends/replies available at that moment, the market baseline as of then (60-day settled cold SMS rate, clamped 0.08–0.35), and probe from the previous sending day within 7 days. Saved = texts after the hold point; replies lost = those saved texts that actually got a reply.

## Auto cold days (per line)

Days: 12 · would hold on 2 · texts sent 580 · texts saved 24 · replies lost 3

| Scope | Day | Probe | Sent | Replies | Rate | Held | Saved | Replies lost |
|---|---|:---:|---:|---:|---:|---|---:|---:|
| Sacramento (line +19168204640) | 2026-12-07 | no | 5 | 1 | 20.0% | — | 0 | 0 |
| Sacramento (line +19168204640) | 2026-12-08 | no | 100 | 12 | 12.0% | — | 0 | 0 |
| Sacramento (line +19168204640) | 2026-12-09 | no | 100 | 15 | 15.0% | — | 0 | 0 |
| Sacramento (line +19168204640) | 2026-12-10 | no | 28 | 2 | 7.1% | — | 0 | 0 |
| Sacramento (line +19168204640) | 2026-12-14 | no | 50 | 2 | 4.0% | after 32 (12:12) | 18 | 2 |
| Sacramento (line +19168204640) | 2026-12-15 | yes | 29 | 1 | 3.4% | after 23 (11:25) | 6 | 1 |
| Portland (line +19714803552) | 2026-12-07 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Portland (line +19714803552) | 2026-12-08 | no | 85 | 15 | 17.6% | — | 0 | 0 |
| Portland (line +19714803552) | 2026-12-09 | no | 100 | 26 | 26.0% | — | 0 | 0 |
| Portland (line +19714803552) | 2026-12-10 | no | 32 | 6 | 18.8% | — | 0 | 0 |
| Southern California (line +19094965572) | 2026-12-14 | no | 25 | 4 | 16.0% | — | 0 | 0 |
| Southern California (line +19094965572) | 2026-12-15 | no | 25 | 0 | 0.0% | — | 0 | 0 |

## Manual cold days (initial_outreach SMS per market, last 45 days)

Days: 74 · would hold on 3 · texts sent 1973 · texts saved 71 · replies lost 10

| Scope | Day | Probe | Sent | Replies | Rate | Held | Saved | Replies lost |
|---|---|:---:|---:|---:|---:|---|---:|---:|
| Sacramento | 2026-11-27 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Sacramento | 2026-11-30 | no | 101 | 14 | 13.9% | — | 0 | 0 |
| Sacramento | 2026-12-01 | no | 101 | 9 | 8.9% | — | 0 | 0 |
| Sacramento | 2026-12-02 | no | 21 | 1 | 4.8% | — | 0 | 0 |
| Sacramento | 2026-12-03 | yes | 89 | 9 | 10.1% | — | 0 | 0 |
| Sacramento | 2026-12-07 | no | 73 | 13 | 17.8% | — | 0 | 0 |
| Sacramento | 2026-12-08 | no | 100 | 12 | 12.0% | — | 0 | 0 |
| Sacramento | 2026-12-09 | no | 100 | 15 | 15.0% | — | 0 | 0 |
| Sacramento | 2026-12-10 | no | 28 | 2 | 7.1% | — | 0 | 0 |
| Sacramento | 2026-12-14 | no | 49 | 2 | 4.1% | after 32 (12:18) | 17 | 2 |
| Sacramento | 2026-12-15 | yes | 29 | 1 | 3.4% | after 23 (11:25) | 6 | 1 |
| Southern California | 2026-12-14 | no | 25 | 4 | 16.0% | — | 0 | 0 |
| Southern California | 2026-12-15 | no | 25 | 0 | 0.0% | — | 0 | 0 |
| Portland | 2026-11-02 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Portland | 2026-11-12 | no | 33 | 8 | 24.2% | — | 0 | 0 |
| Portland | 2026-11-13 | no | 53 | 9 | 17.0% | — | 0 | 0 |
| Portland | 2026-11-14 | no | 15 | 3 | 20.0% | — | 0 | 0 |
| Portland | 2026-11-15 | no | 15 | 2 | 13.3% | — | 0 | 0 |
| Portland | 2026-11-16 | no | 68 | 16 | 23.5% | — | 0 | 0 |
| Portland | 2026-11-17 | no | 7 | 2 | 28.6% | — | 0 | 0 |
| Portland | 2026-11-18 | no | 18 | 2 | 11.1% | — | 0 | 0 |
| Portland | 2026-11-19 | no | 6 | 0 | 0.0% | — | 0 | 0 |
| Portland | 2026-11-23 | no | 30 | 3 | 10.0% | — | 0 | 0 |
| Portland | 2026-11-30 | yes | 77 | 15 | 19.5% | — | 0 | 0 |
| Portland | 2026-12-01 | no | 110 | 10 | 9.1% | after 62 (10:52) | 48 | 7 |
| Portland | 2026-12-02 | no | 37 | 3 | 8.1% | — | 0 | 0 |
| Portland | 2026-12-03 | yes | 53 | 10 | 18.9% | — | 0 | 0 |
| Portland | 2026-12-07 | no | 39 | 5 | 12.8% | — | 0 | 0 |
| Portland | 2026-12-08 | no | 85 | 15 | 17.6% | — | 0 | 0 |
| Portland | 2026-12-09 | no | 100 | 26 | 26.0% | — | 0 | 0 |
| Portland | 2026-12-10 | no | 32 | 6 | 18.8% | — | 0 | 0 |
| Regional | 2026-11-02 | no | 14 | 5 | 35.7% | — | 0 | 0 |
| Regional | 2026-11-03 | no | 36 | 12 | 33.3% | — | 0 | 0 |
| Regional | 2026-11-04 | no | 16 | 7 | 43.8% | — | 0 | 0 |
| Regional | 2026-11-09 | no | 24 | 6 | 25.0% | — | 0 | 0 |
| Regional | 2026-11-10 | no | 56 | 9 | 16.1% | — | 0 | 0 |
| Regional | 2026-11-12 | yes | 21 | 4 | 19.0% | — | 0 | 0 |
| Regional | 2026-11-13 | yes | 41 | 11 | 26.8% | — | 0 | 0 |
| Regional | 2026-11-14 | no | 4 | 1 | 25.0% | — | 0 | 0 |
| Regional | 2026-11-15 | no | 5 | 1 | 20.0% | — | 0 | 0 |
| Regional | 2026-11-16 | no | 19 | 4 | 21.1% | — | 0 | 0 |
| Regional | 2026-11-18 | no | 13 | 5 | 38.5% | — | 0 | 0 |
| Regional | 2026-11-19 | no | 3 | 1 | 33.3% | — | 0 | 0 |
| Regional | 2026-11-20 | no | 5 | 2 | 40.0% | — | 0 | 0 |
| Regional | 2026-11-23 | no | 11 | 4 | 36.4% | — | 0 | 0 |
| Regional | 2026-11-30 | no | 26 | 5 | 19.2% | — | 0 | 0 |
| Regional | 2026-12-01 | no | 12 | 0 | 0.0% | — | 0 | 0 |
| Regional | 2026-12-02 | no | 13 | 2 | 15.4% | — | 0 | 0 |
| Regional | 2026-12-03 | no | 12 | 4 | 33.3% | — | 0 | 0 |
| Regional | 2026-12-07 | no | 17 | 4 | 23.5% | — | 0 | 0 |
| Regional | 2026-12-08 | no | 14 | 2 | 14.3% | — | 0 | 0 |
| Regional | 2026-12-09 | no | 4 | 1 | 25.0% | — | 0 | 0 |
| Local | 2026-11-02 | no | 1 | 1 | 100.0% | — | 0 | 0 |
| Local | 2026-11-03 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-11-04 | no | 2 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-11-09 | no | 6 | 3 | 50.0% | — | 0 | 0 |
| Local | 2026-11-10 | no | 2 | 1 | 50.0% | — | 0 | 0 |
| Local | 2026-11-12 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-11-13 | no | 2 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-11-15 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-11-16 | no | 2 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-11-18 | no | 2 | 2 | 100.0% | — | 0 | 0 |
| Local | 2026-11-23 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-11-30 | no | 1 | 1 | 100.0% | — | 0 | 0 |
| Local | 2026-12-03 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-12-07 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Local | 2026-12-09 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Coast | 2026-11-03 | no | 1 | 0 | 0.0% | — | 0 | 0 |
| Coast | 2026-11-10 | no | 2 | 1 | 50.0% | — | 0 | 0 |
| Coast | 2026-11-19 | no | 11 | 1 | 9.1% | — | 0 | 0 |
| Coast | 2026-11-20 | no | 6 | 3 | 50.0% | — | 0 | 0 |
| Coast | 2026-11-30 | no | 16 | 5 | 31.3% | — | 0 | 0 |
| Coast | 2026-12-01 | no | 9 | 1 | 11.1% | — | 0 | 0 |
| Coast | 2026-12-07 | no | 16 | 4 | 25.0% | — | 0 | 0 |
