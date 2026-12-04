# Roadmap

Move to Yandex (primary) with Timeweb as standby — switched 04.12.2026.

- [ ] User checks CRM after the switch: login, save a request, upload a file, send to Doorium.
- [ ] After DNS settles: enable http->https redirect on Yandex nginx; remove the temporary api proxy on Timeweb.
- [ ] Decide Telegram notifications on Yandex (NOTIFY_DRIVER is "both"; user earlier wanted Telegram off).
- [ ] Turn Timeweb VPS into a standby: drop old slot "yandex", re-seed its DB as a replica of Yandex, put a copy of the site build there.
- [ ] Daily DB dump + Yandex disk snapshots; short failover runbook.
- [ ] Point the backend deploy workflow (GitHub secrets) at the Yandex VM.
- [ ] User rotates the secrets that were pasted in chat.
- [ ] Switch off the Timeweb App once the standby copy of the site exists.
- [ ] Deploy "load only what is visible" (code done 04.12.2026) to Yandex: git pull, restart backend, rebuild site; user checks calendar and dashboards.
- [ ] Optional next: ManagerAssign, ManagerFiles and AvailabilityPage still load up to 1000 requests.
