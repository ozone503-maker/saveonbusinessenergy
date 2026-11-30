// GET / POST /api/reels — reel library, 30-day posting calendar, traction stats (v8).
// Same CommonJS style as api/blasts.js. No auth (v3); `author` is audit-only.
//
// Flow: Muse adds reels (GitHub file URL + keyword caption) -> `schedule`
// lays them across the next N days in rotation -> a bot reads `GET ?due=1`,
// pushes each due item to Buffer, then calls `mark` with the Buffer id ->
// `stats` records views as they come in -> `promote` flags the winners
// for ad spend. Ad spend itself is Jessie's call, never made here.
const db = require('./_db');

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Body is not valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

const URL_RE = /^https?:\/\/\S+$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Pure: lay `reelIds` across `days` days, `times` per day, round-robin.
// Returns [{reel_id, date, time}]. Consecutive slots never repeat a reel
// when there is more than one reel.
function buildCalendar(reelIds, startDate, days, times) {
  const out = [];
  const [y, m, d] = startDate.split('-').map(Number);
  let k = 0;
  for (let day = 0; day < days; day += 1) {
    const dt = new Date(Date.UTC(y, m - 1, d + day));
    const date = dt.toISOString().slice(0, 10);
    for (const time of times) {
      out.push({ reel_id: reelIds[k % reelIds.length], date, time });
      k += 1;
    }
  }
  return out;
}

module.exports = async function handler(req, res) {
  if (req.method === 'GET') {
    try {
      if (req.query && req.query.due) {
        const due = await db.query(
          "SELECT p.id, p.platform, p.scheduled_for, r.title, r.file_url, r.caption FROM post_schedule p JOIN reels r ON r.id = p.reel_id " +
            "WHERE p.status = 'queued' ORDER BY p.scheduled_for ASC LIMIT 50"
        );
        return res.status(200).json({ queued: due.rows });
      }
      const reels = await db.query(
        "SELECT r.*, COALESCE(MAX(s.views),0)::int AS best_views FROM reels r LEFT JOIN reel_stats s ON s.reel_id = r.id GROUP BY r.id ORDER BY best_views DESC, r.id ASC"
      );
      const upcoming = await db.query(
        "SELECT p.*, r.title FROM post_schedule p JOIN reels r ON r.id = p.reel_id WHERE p.scheduled_for >= now() - interval '1 day' ORDER BY p.scheduled_for ASC LIMIT 200"
      );
      return res.status(200).json({ reels: reels.rows, schedule: upcoming.rows });
    } catch (err) {
      console.error('reels GET failed', err.code || err.message);
      return res.status(500).json({ error: 'Could not load reels.' });
    }
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return res.status(400).json({ error: 'Body is not valid JSON.' });
  }
  const actor = String(body.author || 'Muse').trim().slice(0, 80) || 'Muse';
  const action = String(body.action || '');

  try {
    if (action === 'add-reels') {
      const rows = Array.isArray(body.reels) ? body.reels.slice(0, 50) : [];
      let added = 0;
      const skipped = [];
      for (const [i, r] of rows.entries()) {
        const title = String((r && r.title) || '').trim();
        const file_url = String((r && r.file_url) || '').trim();
        const caption = String((r && r.caption) || '').trim();
        if (!title || !URL_RE.test(file_url) || !caption) {
          skipped.push({ row: i + 1, reason: 'needs title, http(s) file_url, and caption' });
          continue;
        }
        const ins = await db.query(
          'INSERT INTO reels (title, file_url, caption, created_by) SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM reels WHERE file_url = $2) RETURNING id',
          [title, file_url, caption, actor]
        );
        if (ins.rows.length) added += 1; else skipped.push({ row: i + 1, reason: 'already in library' });
      }
      return res.status(201).json({ added, skipped });
    }

    if (action === 'schedule') {
      const startDate = String(body.start_date || '');
      const days = Math.min(60, Math.max(1, Number(body.days) || 30));
      const times = Array.isArray(body.times) && body.times.length ? body.times.map(String) : ['10:00'];
      if (!DATE_RE.test(startDate) || !times.every((t) => TIME_RE.test(t))) {
        return res.status(400).json({ error: 'start_date must be YYYY-MM-DD and times must be HH:MM (Central).' });
      }
      const reels = await db.query("SELECT id FROM reels WHERE status IN ('ready','promote') ORDER BY id ASC");
      if (!reels.rows.length) return res.status(409).json({ error: 'No reels in the library yet.' });
      const plan = buildCalendar(reels.rows.map((r) => r.id), startDate, days, times);
      for (const p of plan) {
        await db.query(
          "INSERT INTO post_schedule (reel_id, scheduled_for) VALUES ($1, (($2 || ' ' || $3)::timestamp AT TIME ZONE 'America/Chicago'))",
          [p.reel_id, p.date, p.time]
        );
      }
      return res.status(201).json({ scheduled: plan.length, first: plan[0], last: plan[plan.length - 1] });
    }

    if (action === 'mark') {
      const id = Number(body.schedule_id);
      const status = String(body.status || 'scheduled');
      if (!Number.isInteger(id) || !['scheduled', 'posted', 'failed'].includes(status)) {
        return res.status(400).json({ error: "A schedule_id and status 'scheduled', 'posted' or 'failed' are required." });
      }
      const r = await db.query(
        'UPDATE post_schedule SET status=$1, buffer_post_id=COALESCE($2, buffer_post_id) WHERE id=$3 RETURNING *',
        [status, body.buffer_post_id ? String(body.buffer_post_id) : null, id]
      );
      if (!r.rows.length) return res.status(404).json({ error: 'Schedule item not found.' });
      return res.status(200).json({ item: r.rows[0] });
    }

    if (action === 'stats') {
      const id = Number(body.reel_id);
      const n = (k) => Math.max(0, Number(body[k]) || 0);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'A reel_id is required.' });
      await db.query(
        'INSERT INTO reel_stats (reel_id, views, likes, shares, saves) VALUES ($1,$2,$3,$4,$5)',
        [id, n('views'), n('likes'), n('shares'), n('saves')]
      );
      return res.status(201).json({ ok: true });
    }

    if (action === 'promote') {
      const id = Number(body.reel_id);
      const r = await db.query("UPDATE reels SET status='promote' WHERE id=$1 RETURNING *", [id]);
      if (!r.rows.length) return res.status(404).json({ error: 'Reel not found.' });
      return res.status(200).json({ reel: r.rows[0], note: 'Flagged for ad spend. Spending is Jessie\'s call.' });
    }

    return res.status(400).json({ error: "Action must be 'add-reels', 'schedule', 'mark', 'stats', or 'promote'." });
  } catch (err) {
    console.error('reels ' + action + ' failed', err.code || err.message);
    return res.status(500).json({ error: 'Reels action failed.' });
  }
};
module.exports.buildCalendar = buildCalendar;
