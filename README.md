# Rubik's Cube solver — make.fun bounty

Build the best Rubik's Cube solver, 29 November 2026
(https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)

My own implementation of Kociemba's two-phase algorithm: a safe first
solution (<= 22 moves), then deterministic node-budgeted improvement passes
(15M nodes, then 20M nodes with reversed move order for cubes still >= 20
moves). No clock, no randomness, no network, no external dependencies —
only Node built-ins. Runs as `node /bot/main.ts`, reads
`/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`.

Practice set score: 662,198 (house baseline two-phase 1.0.0: 564,967).
Mean solution length on practice: 19.5 moves (baseline: 21.6).

Submission files: `main.ts`, `LICENSE` (MIT), `README.md`.
The `kit/` directory is local reference material only and is NOT part of
the submission.
