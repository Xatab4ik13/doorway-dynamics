# Roadmap

Move to Yandex (primary) with Timeweb as standby — switched 04.12.2026.

- [ ] User checks CRM after the switch: login, save a request, upload a file, send to Doorium.
- [ ] Standby: DB replica on Timeweb is live (04.12.2026); still to do — copy of the site build + nginx site config on Timeweb.
- [ ] Daily DB dump + Yandex disk snapshots; short failover runbook.
- [ ] Point the backend deploy workflow (GitHub secrets) at the Yandex VM.
- [ ] User rotates the secrets that were pasted in chat.
- [ ] Switch off the Timeweb App once the standby copy of the site exists.
- [ ] Deploy "load only what is visible" (code done 04.12.2026) to Yandex: git pull, restart backend, rebuild site; user checks calendar and dashboards.
- [ ] Optional next: ManagerAssign, ManagerFiles and AvailabilityPage still load up to 1000 requests.
- [ ] 8-digit passwords are deployed on Yandex (12.12.2026); user still has to press «Выдать новые пароли всем» and hand out the Excel file, and disable the compromised «Дориум» account.

Notifications rework (TZ 15.12.2026): PUSH only, SMS and Telegram removed.

- [x] Backend: push.js (Web Push + APNs + FCM, log, retries, dead tokens), requestEvents.js, /api/push/register, /api/push/unregister, /api/admin/push-test, /api/admin/push-log; bot.js and notify.js deleted.
- [x] CRM: Telegram ID removed from registration and accounts; test-push button in the account card.
- [ ] User deploys to Yandex: git pull, npm install, pm2 restart primedoor-api, pm2 delete primedoor-bot.
- [ ] Waits on user: Apple key (.p8, Key ID, Team ID) and Firebase service account JSON on the server; APNs/FCM delivery is untested against real services until then.
- [ ] Waits on user: iOS/Android apps do not exist in this project; delivery to phones can be checked only once they call /api/push/register.

Offline sync support for the iOS app (16.12.2026): Idempotency-Key, X-Expected-Updated-At, executor access checks, attachment merge.

- [x] Backend code, tests, docs/sync-api.md.
- [ ] User deploys to Yandex: git pull, run backend/migrations/sync_versions.sql as postgres, pm2 restart, rebuild site (comment "(изменён)" label depends on it).
- [ ] Untested against a real database and the real iOS app; verify after deploy with the curl checks given in chat.
