# SOBE Lead Engine: outreach rotation + TikTok reels (v8, 2026-11-29)

## The loop

1. Hunter / Enricher / Ingestor fill `contacts` (unchanged).
2. Muse drafts an email template: `POST /api/outreach {action:'create-template'}`.
3. Jessie approves it once: `{action:'approve-template', author:'Jessie'}`.
4. The Sender runs it: `{action:'run', template_id, limit}`. Each send
   is spread across active senders under their daily cap and logged.
5. Muse adds reels: `POST /api/reels {action:'add-reels', reels:[{title,file_url,caption}]}`.
6. `{action:'schedule', start_date:'2026-12-01', days:30, times:['10:00','16:00']}`
   lays them out in rotation (Central time).
7. The Poster bot reads `GET /api/reels?due=1`, schedules each in Buffer,
   and calls `{action:'mark', schedule_id, buffer_post_id}`.
8. Views go in with `{action:'stats', reel_id, views, likes, shares, saves}`.
   Winners get `{action:'promote', reel_id}`.

## Setup facts

- Run `migrations/002-outreach-and-reels.sql` once on Neon.
- Env vars: `RESEND_API_KEY` (exists), `SOBE_MAILING_ADDRESS` (new).
- Each sender's from_email must be a verified Resend domain/address.
- Audience for outreach: `contacts.unsubscribed = FALSE`, city in
  Houston / Dallas / Fort Worth / Corpus Christi, not already sent this template.
- Tests: `node --test test/*.test.js`.
