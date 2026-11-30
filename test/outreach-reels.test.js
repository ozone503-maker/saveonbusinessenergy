const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const db = require('../api/_db');
const outreach = require('../api/outreach');
const reels = require('../api/reels');

function invoke(handler, body) {
  const req = new EventEmitter();
  req.method = 'POST';
  const res = { headers: {}, setHeader() {}, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  const p = handler(req, res);
  process.nextTick(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
  return p.then(() => res);
}

describe('planRotation', () => {
  it('spreads sends across senders and respects caps', () => {
    const slots = outreach.planRotation([{ id: 1, remaining: 2 }, { id: 2, remaining: 5 }], 6);
    assert.equal(slots.length, 6);
    assert.equal(slots.filter((s) => s.id === 1).length, 2);
    assert.deepEqual(slots.slice(0, 4).map((s) => s.id), [1, 2, 1, 2]);
  });
  it('stops when capacity runs out', () => {
    assert.equal(outreach.planRotation([{ id: 1, remaining: 3 }], 10).length, 3);
  });
});

describe('buildCalendar', () => {
  it('rotates reels across days and times', () => {
    const plan = reels.buildCalendar([1, 2, 3], '2026-12-01', 3, ['10:00', '16:00']);
    assert.equal(plan.length, 6);
    assert.equal(plan[0].date, '2026-12-01');
    assert.equal(plan[5].date, '2026-12-03');
    assert.notEqual(plan[0].reel_id, plan[1].reel_id);
  });
});

describe('template gate', () => {
  let calls;
  beforeEach(() => { calls = []; db.query = async (sql) => { calls.push(sql); return { rows: [] }; }; });

  it('rejects the word broker', async () => {
    const r = await invoke(outreach, { action: 'create-template', name: 'x', body: 'We are a broker', subject_options: ['hi'] });
    assert.equal(r.code, 400);
  });
  it('a bot cannot approve its own template', async () => {
    const r = await invoke(outreach, { action: 'approve-template', template_id: 1, author: 'Muse' });
    assert.equal(r.code, 403);
    assert.equal(calls.length, 0);
  });
  it('run refuses a template that is not approved', async () => {
    process.env.RESEND_API_KEY = 'x';
    process.env.SOBE_MAILING_ADDRESS = '1 Main St, Houston TX';
    db.query = async () => ({ rows: [{ id: 1, status: 'draft', subject_options: ['a'], body: 'b', cta: 'c' }] });
    const r = await invoke(outreach, { action: 'run', template_id: 1 });
    assert.equal(r.code, 409);
  });
});
