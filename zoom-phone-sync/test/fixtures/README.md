# Zoom Phone webhook fixtures

**Built from Zoom's published reference, not captured.** Each file follows the example payload and
field list for its event in Zoom's Phone webhooks reference
(<https://developers.zoom.us/docs/api/phone/events/>, read 2026-12-16): `phone.caller_call_element_completed`,
`phone.callee_call_element_completed`, `phone.sms_sent` and `phone.sms_received`. Enum values
(`result`, `event`, `*_ext_type`, `*_number_type`, `owner.type`) are ones the reference lists.

What the reference settles, and the parser relies on:

- Call deliveries put the Zoom user id once, at `payload.object.user_id`. The elements in
  `call_elements` carry none.
- On a text, `sender` and `to_members[]` use `id` (not `user_id`). `owner` has `type` and `id` but
  no name, so the staff name comes from the staff party's `display_name`. On a received text, the
  staff line's member has `is_message_owner: true`.

Left out on purpose: `failure_reason` (failed sends only), `operator_*` and `handler_*` (transfers),
`team_id` (call queue and auto receptionist owners), attachment entries and
`phone_number_campaign_opt_statuses`. The parser reads none of them.

All numbers are in the fictional 555-01xx range, IPs are documentation ranges, and all names and
ids are made up. `recording_id`, `voicemail_id` and the `SECRET-TEXT` messages are there so tests
can check they never reach storage.

Real sandbox deliveries (#50) are still to confirm all this. To replace these files with them: save
each raw delivery as JSON and run `node scripts/redact-capture.mjs <capture.json>... --out test/fixtures`.
It replaces names, numbers (with 555-01xx stand-ins), emails, ids and message text, consistently
across files, and lists any string it kept because no rule matched. Check those by hand before
committing.
