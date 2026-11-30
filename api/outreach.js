// GET / POST /api/outreach — approved-template cold outreach on a sender rotation (v8).
// Same CommonJS style as api/blasts.js. No framework. v3 rule stands: no auth,
// `author` is audit-only.
//
// THE GATE (Jessie's ruling, 2026-11-29): a template is approved ONCE. After
// that the rotation sends from it on its own. The gate is in the database:
//   email_templates.status 'draft'    -> bots may write it, nothing can send it.
//   email_templates.status 'approved' -> approved_by + approved_at set, the
//      `run` action may send from it, no per-send confirm.
// A bot cannot approve its own template: approve-template needs the author
// field to be Jessie or Gavin.
//
// Rotation: each run spreads sends across active senders, never past a
// sender's daily_cap (counted from outreach_log, Central time day).
// One send per contact per template (UNIQUE contact_id + template_id).
// Audience: contacts.unsubscribed = FALSE, deregulated cities only
// (Houston, Dallas, Fort Worth, Corpus Christi).
// Env: RESEND_API_KEY. SOBE_MAILING_ADDRESS (printed in every footer).
const db = require('./_db');

const CITIES = ['houston', 'dallas', 'fort worth', 'corpus christi'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_PER_RUN = 200;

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

function footer(email) {
  const base = process.env.SITE_URL || 'https://saveonbusinessenergy.com';
  const addr = process.env.SOBE_MAILING_ADDRESS || '';
  return (
    '<hr><p style="font-size:12px;color:#666;">You are receiving this because your business ' +
    'was listed as a Texas commercial energy contact. ' +
    (addr ? addr + '. ' : '') +
    '<a href="' + base + '/leads?unsubscribe=' + encodeURIComponent(email) +
    '">Unsubscribe</a>: one click and we will not email you again.</p>'
  );
}

// Pure: given senders with `remaining` capacity, hand out n slots round-robin.
function planRotation(senders, n) {
  const pool = senders.map((s) => ({ ...s })).filter((s) => s.remaining > 0);
  const slots = [];
  let i = 0;
  while (slots.length < n && pool.some((s) => s.remaining > 0)) {
    const s = pool[i % pool.length];
    if (s.remaining > 0) {
      slots.push(s);
      s.remaining -= 1;
    }
    i += 1;
  }
  return slots;
}

async function senderLoad() {
  const r = await db.query(
    "SELECT s.id, s.from_name, s.from_email, s.daily_cap, s.status, " +
      "COALESCE(l.n, 0)::int AS sent_today " +
      "FROM senders s LEFT JOIN (SELECT sender_id, COUNT(*) AS n FROM outreach_log " +
      "WHERE status = 'sent' AND sent_at >= date_trunc('day', now() AT TIME ZONE 'America/Chicago') AT TIME ZONE 'America/Chicago' " +
      "GROUP BY sender_id) l ON l.sender_id = s.id ORDER BY s.id"
  );
  return r.rows.map((s) => ({ ...s, remaining: s.status === 'active' ? Math.max(0, s.daily_cap - s.sent_today) : 0 }));
}

module.exports = async function handler(req, res) {
  if (req.method === 'GET') {
    try {
      const templates = await db.query('SELECT * FROM email_templates ORDER BY created_at DESC LIMIT 100');
      const senders = await senderLoad();
      const totals = await db.query(
        "SELECT COUNT(*) FILTER (WHERE status='sent')::int AS sent, COUNT(*) FILTER (WHERE status='failed')::int AS failed FROM outreach_log"
      );
      return res.status(200).json({
        templates: templates.rows,
        senders,
        capacity_today: senders.reduce((a, s) => a + s.remaining, 0),
        totals: totals.rows[0],
      });
    } catch (err) {
      console.error('outreach GET failed', err.code || err.message);
      return res.status(500).json({ error: 'Could not load outreach.' });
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
    if (action === 'create-template') {
      const name = String(body.name || '').trim();
      const text = String(body.body || '').trim();
      const subjects = Array.isArray(body.subject_options) ? body.subject_options.map((s) => String(s).trim()).filter(Boolean) : [];
      if (!name || !text || !subjects.length) {
        return res.status(400).json({ error: 'A template needs a name, a body, and at least one subject.' });
      }
      if (/\bbrokers?\b/i.test(text + ' ' + subjects.join(' '))) {
        return res.status(400).json({ error: "Never call Jessie or USA Energy Partners a 'broker'." });
      }
      const r = await db.query(
        "INSERT INTO email_templates (name, subject_options, body, cta, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *",
        [name, subjects, text, String(body.cta || '').trim() || 'Get a free review — no fee, no obligation.', actor]
      );
      return res.status(201).json({ template: r.rows[0], note: 'Draft. Nothing can send from it until Jessie approves it.' });
    }

    if (action === 'approve-template') {
      if (actor !== 'Jessie' && actor !== 'Gavin') {
        return res.status(403).json({ error: 'Only Jessie or Gavin can approve a template.' });
      }
      const id = Number(body.template_id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'A template id is required.' });
      const r = await db.query(
        "UPDATE email_templates SET status='approved', approved_by=$1, approved_at=now() WHERE id=$2 AND status='draft' RETURNING *",
        [actor, id]
      );
      if (!r.rows.length) return res.status(409).json({ error: 'Template not found, or not a draft.' });
      return res.status(200).json({ template: r.rows[0], note: 'Approved. The rotation can now send from it.' });
    }

    if (action === 'retire-template') {
      const id = Number(body.template_id);
      const r = await db.query("UPDATE email_templates SET status='retired' WHERE id=$1 RETURNING *", [id]);
      if (!r.rows.length) return res.status(404).json({ error: 'Template not found.' });
      return res.status(200).json({ template: r.rows[0] });
    }

    if (action === 'add-sender') {
      const from_name = String(body.from_name || '').trim();
      const from_email = String(body.from_email || '').trim().toLowerCase();
      const cap = body.daily_cap === undefined ? 40 : Number(body.daily_cap);
      if (!from_name || !EMAIL_RE.test(from_email) || !Number.isInteger(cap) || cap < 0) {
        return res.status(400).json({ error: 'A sender needs a from_name, a valid from_email, and a whole-number daily_cap.' });
      }
      const r = await db.query(
        "INSERT INTO senders (from_name, from_email, daily_cap) VALUES ($1,$2,$3) ON CONFLICT (from_email) DO UPDATE SET from_name=EXCLUDED.from_name, daily_cap=EXCLUDED.daily_cap RETURNING *",
        [from_name, from_email, cap]
      );
      return res.status(201).json({ sender: r.rows[0] });
    }

    if (action === 'set-sender') {
      const id = Number(body.sender_id);
      const status = String(body.status || '');
      if (!Number.isInteger(id) || !['active', 'paused'].includes(status)) {
        return res.status(400).json({ error: "A sender id and status 'active' or 'paused' are required." });
      }
      const r = await db.query('UPDATE senders SET status=$1 WHERE id=$2 RETURNING *', [status, id]);
      if (!r.rows.length) return res.status(404).json({ error: 'Sender not found.' });
      return res.status(200).json({ sender: r.rows[0] });
    }

    if (action === 'run') {
      const id = Number(body.template_id);
      const limit = Math.min(MAX_PER_RUN, Math.max(1, Number(body.limit) || 50));
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) return res.status(500).json({ error: 'RESEND_API_KEY is not configured on the server.' });
      if (!process.env.SOBE_MAILING_ADDRESS) {
        return res.status(500).json({ error: 'SOBE_MAILING_ADDRESS is not set. Add the business mailing address in Vercel so every email footer carries it.' });
      }
      const t = await db.query("SELECT * FROM email_templates WHERE id=$1 LIMIT 1", [id]);
      if (!t.rows.length) return res.status(404).json({ error: 'Template not found.' });
      const tpl = t.rows[0];
      if (tpl.status !== 'approved') {
        return res.status(409).json({ error: 'Only an approved template can send. This one is ' + tpl.status + '.' });
      }
      const senders = await senderLoad();
      const audience = await db.query(
        "SELECT c.id, c.email, c.name FROM contacts c WHERE c.unsubscribed = FALSE " +
          "AND lower(btrim(c.city)) = ANY($1) " +
          "AND NOT EXISTS (SELECT 1 FROM outreach_log o WHERE o.contact_id = c.id AND o.template_id = $2) " +
          "ORDER BY c.created_at ASC LIMIT $3",
        [CITIES, id, limit]
      );
      const slots = planRotation(senders, audience.rows.length);
      let sent = 0;
      let failed = 0;
      for (let i = 0; i < slots.length; i += 1) {
        const c = audience.rows[i];
        const s = slots[i];
        const subject = tpl.subject_options[i % tpl.subject_options.length];
        const html =
          '<p>Hi ' + (c.name ? c.name : 'there') + ',</p>' + tpl.body +
          '<p><strong>' + tpl.cta + '</strong></p>' + footer(c.email);
        let ok = false;
        let resendId = null;
        try {
          const r = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              from: s.from_name + ' <' + s.from_email + '>',
              to: [c.email],
              subject,
              html,
              headers: { 'List-Unsubscribe': '<mailto:unsubscribe@saveonbusinessenergy.com>' },
            }),
          });
          ok = r.ok;
          if (ok) resendId = (await r.json()).id || null;
        } catch (e) {
          console.error('outreach send threw', e.message);
        }
        await db.query(
          'INSERT INTO outreach_log (contact_id, template_id, sender_id, resend_id, status) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
          [c.id, id, s.id, resendId, ok ? 'sent' : 'failed']
        );
        if (ok) sent += 1; else failed += 1;
      }
      return res.status(200).json({
        ok: true, sent, failed,
        audience_found: audience.rows.length,
        unsent_for_capacity: Math.max(0, audience.rows.length - slots.length),
      });
    }

    return res.status(400).json({ error: "Action must be 'create-template', 'approve-template', 'retire-template', 'add-sender', 'set-sender', or 'run'." });
  } catch (err) {
    console.error('outreach ' + action + ' failed', err.code || err.message);
    return res.status(500).json({ error: 'Outreach action failed.' });
  }
};
module.exports.planRotation = planRotation;
