# Security regression fixtures — contract `nexus.security-regression/1`

* `vulnerable-ini.js` is the REAL INI parser a naturally routed Parallel run produced (the library of the third real run, final source, repair cycle 1). Its `[__proto__]` section lets attacker-controlled text set a property on `Object.prototype` (reproduced: `parse("[__proto__]\npolluted=yes\n")` makes `({}).polluted === "yes"`). The 236-check historical acceptance passes against it. It is evidence and a fixture; it is never `require`d in a test runner or host process, only inside the isolated child the pack's probe runs in.
* `fixed-ini.js` is the same source with the minimal fix (own-property definition for sections and keys, section creation when the name is not an OWN property). It must pass the pack.
* The probe, payload set and verdict rules are `config/nexus/dev/security-regression-pack.cjs`. A change of any of them is a new version (`/2`), a new digest pinned by the development composition and a new fixture contract; version 1 is frozen.
* The historical acceptance oracle (`tests/live/router-tasks.cjs`, task `C2`/`PX`) is not modified; the suite pins its digest.
