# Experiments

Every live run and every measurement gets an entry: what I expected, what happened, and why the two
differ. The gap between prediction and result is where the learning is.

## Template

```
### YYYY-MM-DD · short title

- **Question:** what am I trying to find out?
- **Setup:** where it ran (local compose / Neon branch), data size, versions, exact command.
- **Prediction:** the number or behaviour I expect, written before running.
- **Result:** what actually happened (numbers, logs, screenshots linked).
- **Why they differ:** the explanation, or "unknown yet" plus the next check.
- **Decision:** what changes because of this.
```

## Entries

### 2026-12-01 · Double upsert of 10,000 items

- **Question:** is the item upsert idempotent at scale, and how long does a full re-sync take?
- **Setup:** local compose, Postgres 16.16, Apple M4. 10,000 synthetic issues (500-char bodies) upserted in batches of 500 inside one transaction, then the same 10,000 again. Three runs.
- **Prediction:** second pass writes 0 changes and 0 outbox rows. No timing prediction was written down beforehand.
- **Result:** first pass 516–540 ms (10,000 created, 10,000 change rows, 10,000 outbox rows). Second pass 203–212 ms with 0 created, 0 updated, 0 deleted; change and outbox counts unchanged at 10,000.
- **Why they differ:** they match on correctness. The second pass is about 2.5× faster because `ON CONFLICT … WHERE content_hash IS DISTINCT FROM …` skips the row update, so no new row versions, index entries, change rows or outbox rows are written.
- **Decision:** keep batches of 500 and one statement per batch. Next time, predict the timing first.
