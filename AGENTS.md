# Project rules

- Public (no sign-in) POST handlers in backend/server.js call `rejectSpam` from backend/spamGuard.js first, and their forms render `HoneypotField` and send its value. Why: the browser captcha is not verified by the server, bots post to the API directly.
- Sign-in rules live in backend/loginGuard.js: PIN login is locked per phone after repeated wrong PINs, and endpoints meant only for the bot require `isInternalCall`. Why: a 4-digit PIN is brute-forceable and the Telegram confirm endpoint issued tokens to any caller.
