# Reject the 825-byte editing cue

Frozen at 366eed2. All 24 pairs finished. The attempt log and usage ledger both contain 53 entries (240 authorized). No provider failures or stored overs. No production change.

| Source bytes | Arm | First overs / retries | Input / cached read / write / output tokens | USD proxy | Median / p90 ms |
|---|---|---|---|---|---|
|825–895|Control|0 / 0|22414 / 0 / 0 / 1259|0.274500|3234 / 3679|
|825–895|Cue|1 / 1|24648 / 0 / 0 / 1400|0.302480|3251 / 3896|
|896–1025|Control|0 / 0|23008 / 0 / 0 / 1298|0.282000|3318 / 3620|
|896–1025|Cue|4 / 4|30081 / 1792 / 0 / 1759|0.372962|3298 / 6493|
|All|Control|0 / 0|45422 / 0 / 0 / 2557|0.556500|3299 / 3679|
|All|Cue|5 / 5|54729 / 1792 / 0 / 3159|0.675442|3298 / 6451|

Cue minus control: five more retries (19 ties), higher proxy in 23 pairs, slower in 13 (paired median +6.5 ms). Actual billing unknown. The cue fails the retry, proxy and p90 gates. Stop here. Blind sheets prepared locally; no two-reader review or claim of equivalent retention. No paid judge.

All control replies fit, unlike the fresh workload. Four repetitive templates, a short synthetic prefix and few cache hits limit transfer. Do not infer a production effect or change the predictor from this pilot. Require a more representative control before another trial.
