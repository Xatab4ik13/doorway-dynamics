# Project rules

- Public (no sign-in) POST handlers in backend/server.js call `rejectSpam` from backend/spamGuard.js first, and their forms render `HoneypotField` and send its value. Why: the browser captcha is not verified by the server, bots post to the API directly.
