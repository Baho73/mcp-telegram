# /afk deferred for human review

One line per question. Review on return.

- [2026-06-04T15:22:02.089Z] releaseSocket() unlinks the shared daemon.sock from ANY master.ts-importing process on exit (no lock-ownership guard, unlike releaseLock). Running npm test on the prod VPS deleted the live daemon socket. Fix: guard releaseSocket by lock ownership; and run VPS tests with a throwaway TELEGRAM_SESSION_PATH. — context: M-LOCK/M-MASTER cleanup; production-impacting; separate grace-fix.
