# Bot Memory

Measures scoped Bot memory retrieval, CJK 2-character & code-token matching, project/tag isolation (zero cross-repo leakage), knowledge-update supersession, abstention on unrelated small talk, and context-size efficiency against the legacy 4KB-truncated `MEMORY.md` baseline.

## Run

```sh
cd evals
pnpm bot-memory --out runs/baseline
pnpm bot-memory --out runs/subset --case recall-pr-chinese --case scope-t3code-no-payments-leak
```

- Runs completely offline against an in-memory SQLite database with Migration 212 (`bot_memories`, `bot_memories_fts`, `bot_memories_cjk_fts`), so cost is `$0` and runtime is < 1 second.
- Writes `results.json` and `summary.md` to `--out` and prints the Legacy vs. New comparison table.

## Add a case

Add seed memories to `SEED_MEMORIES` and query expectations to `EVAL_CASES` in `cases.ts`. Never include real user data or secrets.
