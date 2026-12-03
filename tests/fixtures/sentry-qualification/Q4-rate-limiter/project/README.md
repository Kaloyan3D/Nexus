# rate-limiter
`new RateLimiter({ limit })` grants at most `limit` permits until `release()` is called. `acquire()` resolves `true` if a permit was granted and `false` otherwise,
**even when many callers call it at the same time**.
