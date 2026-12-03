# range

`range(start, end, step = 1)` returns the integers `start`, `start + step`, `start + 2 * step`, ... that are **less than `end`**. `end` itself is never included.

- `start` and `end` must be integers, otherwise a `RangeError` is thrown.
- `step` must be a positive integer, otherwise a `RangeError` is thrown.
- If `start >= end` the result is the empty array.
