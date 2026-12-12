# Roadmap

Move to Yandex (primary) with Timeweb as standby — switched 04.12.2026.

- [ ] User checks CRM after the switch: login, save a request, upload a file, send to Doorium.
- [ ] Decide Telegram notifications on Yandex (NOTIFY_DRIVER is "both"; user earlier wanted Telegram off).
- [ ] Standby: DB replica on Timeweb is live (04.12.2026); still to do — copy of the site build + nginx site config on Timeweb.
- [ ] Daily DB dump + Yandex disk snapshots; short failover runbook.
- [ ] Point the backend deploy workflow (GitHub secrets) at the Yandex VM.
- [ ] User rotates the secrets that were pasted in chat.
- [ ] Switch off the Timeweb App once the standby copy of the site exists.
- [ ] Deploy "load only what is visible" (code done 04.12.2026) to Yandex: git pull, restart backend, rebuild site; user checks calendar and dashboards.
- [ ] Optional next: ManagerAssign, ManagerFiles and AvailabilityPage still load up to 1000 requests.
- [ ] 8-digit passwords are deployed on Yandex (12.12.2026); user still has to press «Выдать новые пароли всем» and hand out the Excel file, and disable the compromised «Дориум» account.
