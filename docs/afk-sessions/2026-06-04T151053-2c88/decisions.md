# /afk decisions journal

## 2026-06-04T15:12:10.955Z — Phase4 step1: shared-daemon deployment guide
- class: `reversible-act`
- context: -
- rationale: Docs-only, fully reversible on the afk branch; single clear approach; no contract or code change.
- outcome: Wrote docs/guides/shared-daemon.md; tsc + grace lint clean; committed.

## 2026-06-04T15:22:01.078Z — Phase4 step2: optional client creds
- class: `one-way-door-escalated`
- context: -
- rationale: Changes M-DISPATCH public contract; escalated to Telegram, user picked A (implement).
- outcome: Implemented; 509/509; client without creds connects to daemon. Found+deferred a releaseSocket defect.

