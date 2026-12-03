# Restart / replay comparison (real host, same data root, host process stopped and started)

Fetched through the host's `novaTimeline` operation (activity included) before and after a host restart.

| Feature | Strategy | Activity rows before/after | Outcome before/after | Difference |
|---|---|---|---|---|
| ft_2541daaaa78173e62a65e71a | Parallel (forced) | 408 / 408, identical ids | accepted / accepted | none at all (all top-level fields identical apart from volatile timestamps) |
| ft_cef926fafbaec595a61fb307 | Complex (natural) | 296 / 296 activity rows, identical ids | operator-decision-required / operator-decision-required | exactly one new durable Controller record, `driver_resumed` (lifecycle #5), produced by the restart; ledger (71), the three task journals (120/79/82) are unchanged; the operator gate is still pending and was not decided |
