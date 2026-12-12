# Project rules

- Public (no sign-in) POST handlers in backend/server.js call `rejectSpam` from backend/spamGuard.js first, and their forms render `HoneypotField` and send its value. Why: the browser captcha is not verified by the server, bots post to the API directly.
- Sign-in rules live in backend/loginGuard.js: PIN login is locked per phone after repeated wrong PINs, and endpoints meant only for the bot require `isInternalCall`. Why: a 4-digit PIN is brute-forceable and the Telegram confirm endpoint issued tokens to any caller.
- Employee password rules (length, weak-password check, generation) live in backend/passwords.js, mirrored in src/lib/password.ts; session and device tokens are issued only through `signSession`/`signDevice`, which embed `passwordStamp`. Why: a password change must end every existing login, and the two sides must agree on what a valid password is.
