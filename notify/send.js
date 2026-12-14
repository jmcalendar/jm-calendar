// Mary & John's Calendar: notification sender.
// GitHub Actions runs this every 10 minutes (see .github/workflows/notify.yml).
// It does two jobs:
//   1. Sends the messages the app drops in the "outbox" (new entries, disputes, comments ...).
//   2. Sends reminders for entries that are coming up.
// It needs the Firebase service-account key in the GitHub secret FIREBASE_SERVICE_ACCOUNT.

const admin = require('firebase-admin');

const TZ = 'Europe/Dublin';
const LOOKBACK_MIN = 180;   // a reminder up to 3 hours late is still sent; older ones are skipped
const WHO = { john: 'John', mary: 'Mary' };

/* ---------- time helpers (all reminder times are Irish local time) ---------- */
function tzOffsetMs(epoch) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(epoch));
  const v = {};
  parts.forEach((p) => { v[p.type] = p.value; });
  const asUTC = Date.UTC(+v.year, +v.month - 1, +v.day, +v.hour, +v.minute, +v.second);
  return asUTC - Math.floor(epoch / 1000) * 1000;
}
// "2026-12-08" + "10:00" in Irish time -> epoch milliseconds
function localToEpoch(date, hhmm) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = (hhmm || '00:00').split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - tzOffsetMs(guess);
  t = guess - tzOffsetMs(t);
  return t;
}
function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + n));
  return x.toISOString().slice(0, 10);
}
function localDate(epoch) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(epoch));
}
function niceDay(date, now) {
  const today = localDate(now);
  if (date === today) return 'Today';
  if (date === addDays(today, 1)) return 'Tomorrow';
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
}

/* ---------- repeating entries ---------- */
// Same maths as the app: repeat dates count from rAnchor (the date the repeat was set on).
const REPS = { day: 1, week: 7, '2week': 14, month: 'm', year: 'y' };
function addMonthsClamp(d, k) {
  const [y0, m0, dd] = d.split('-').map(Number);
  let m = m0 - 1 + k; const y = y0 + Math.floor(m / 12); m = ((m % 12) + 12) % 12;
  const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return y + '-' + String(m + 1).padStart(2, '0') + '-' + String(Math.min(dd, dim)).padStart(2, '0');
}
function occ(anchor, rep, k) {
  const s = REPS[rep];
  if (typeof s === 'number') return addDays(anchor, s * k);
  if (s === 'm') return addMonthsClamp(anchor, k);
  if (s === 'y') return addMonthsClamp(anchor, 12 * k);
  return null;
}
// Every date this entry falls on from its current date up to `upto` (inclusive).
function occurrences(e, upto) {
  if (!REPS[e.repeat]) return [e.start];
  const a = e.rAnchor || e.start, out = [e.start];
  let k = 0, n = occ(a, e.repeat, k), g = 0;
  while (n <= e.start && g++ < 5000) n = occ(a, e.repeat, ++k);
  g = 0;
  while (n <= upto && (!e.repeatUntil || n <= e.repeatUntil) && g++ < 400) { out.push(n); n = occ(a, e.repeat, ++k); }
  return out;
}

/* ---------- reminders ---------- */
// When does this entry's reminder go off? Returns epoch ms, or null for no reminder.
// Choices (set per entry in the app): none, at, 15, 60, morning, daybefore.
// Default: 1 hour before if the entry has a time, otherwise 8am on the day.
// Which reminders an entry wants. New entries store a list ("reminds"); older ones a single "remind".
// Codes: week (8am a week before), daybefore (6pm the day before), morning (8am on the day),
//        60 / 15 (minutes before the start time), at (the start time).
function reminderCodes(e) {
  if (Array.isArray(e.reminds)) return e.reminds;
  if (e.remind === 'none') return [];
  if (e.remind) return [e.remind];
  return [e.time ? '60' : 'morning'];   // Automatic
}
function startDayOf(e) {
  // An overnight entry marked "ends on this date, starts the day before" starts on the previous day.
  return (e.time && e.timeEnd && e.timeEnd <= e.time && e.span === 'prev') ? addDays(e.start, -1) : e.start;
}
function startEpoch(e) { return localToEpoch(startDayOf(e), e.time || '08:00'); }
// Every reminder time for one date of an entry: [{ due, kind }], earliest first, no duplicates.
function reminderTimes(e) {
  if (e.kind !== 'date' || !e.start || e.done) return [];
  const sd = startDayOf(e), start = startEpoch(e), out = [];
  for (const c of reminderCodes(e)) {
    if (c === 'week') out.push(localToEpoch(addDays(sd, -7), '08:00'));
    else if (c === 'daybefore') out.push(localToEpoch(addDays(sd, -1), '18:00'));
    else if (c === 'morning') out.push(localToEpoch(e.start, '08:00'));
    else if (!e.time) out.push(localToEpoch(e.start, '08:00'));  // "at / 15 / 60" with no time: 8am
    else if (c === 'at') out.push(start);
    else if (c === '15') out.push(start - 15 * 60000);
    else if (c === '60') out.push(start - 60 * 60000);
  }
  // "Keep nagging me": every hour from N hours before until it starts (timed entries only).
  const nag = +e.nag;
  if (e.time && (nag === 3 || nag === 6 || nag === 12)) for (let h = nag; h >= 1; h--) out.push(start - h * 3600000);
  return [...new Set(out)].sort((a, b) => a - b).map((due) => ({ due }));
}
// Kept for older callers and tests: the first reminder time, or null.
function reminderTime(e) { const t = reminderTimes(e); return t.length ? t[0].due : null; }
function untilText(ms) {
  const m = Math.round(ms / 60000);
  if (m <= 1) return 'starting now';
  if (m < 60) return 'in ' + m + ' minutes';
  const h = Math.round(m / 60);
  if (h < 24) return 'in ' + h + (h === 1 ? ' hour' : ' hours');
  const d = Math.round(h / 24);
  return 'in ' + d + (d === 1 ? ' day' : ' days');
}
function reminderText(e, now, due) {
  let when = niceDay(startDayOf(e), now) + (e.time ? ' at ' + e.time : '');
  if (e.end && e.end !== e.start) when += ' (until ' + niceDay(e.end, now).replace(/^Today$/, 'today').replace(/^Tomorrow$/, 'tomorrow') + ')';
  if (e.time && due) when += ' · ' + untilText(startEpoch(e) - Math.max(due, now));   // time left when it's actually sent
  const whose = e.who === 'both' ? 'Mutual plan' : 'Reminder';
  return { title: whose + ': ' + e.title, body: when + (e.note ? ' · ' + e.note : '') };
}
function recipients(e, all) {
  if (e.who === 'both') return ['john', 'mary'];
  // Tucked behind ("merged into") a mutual plan: the mutual plan's reminder covers it.
  if (e.mergedInto) {
    const t = all.find((x) => x.id === e.mergedInto);
    if (t && t.who === 'both') return [];
  }
  return WHO[e.who] ? [e.who] : [];
}

/* ---------- sending ---------- */
async function sendTo(db, tokensByWho, who, msg) {
  const tokens = tokensByWho[who] || [];
  if (!tokens.length) return 0;
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    data: { title: String(msg.title).slice(0, 120), body: String(msg.body || '').slice(0, 240), e: String(msg.e || ''), tag: String(msg.tag || '') },
    webpush: { headers: { Urgency: 'high', TTL: '86400' } }
  });
  // Phones that have been reset or uninstalled the app: forget their tokens.
  await Promise.all(res.responses.map((r, i) => {
    const code = r.error && r.error.code;
    if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token' || code === 'messaging/invalid-argument') {
      console.log('Removing dead token for', who);
      return db.collection('tokens').doc(tokens[i]).delete().catch(() => {});
    }
    return null;
  }));
  return res.successCount;
}

async function main() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('The FIREBASE_SERVICE_ACCOUNT secret is missing (GitHub > Settings > Secrets and variables > Actions).');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
  const db = admin.firestore();
  const now = Date.now();

  // Who gets what: tokens saved by each phone that turned notifications on.
  const tokensByWho = {};
  (await db.collection('tokens').get()).forEach((d) => {
    const w = d.get('who');
    if (WHO[w]) (tokensByWho[w] = tokensByWho[w] || []).push(d.id);
  });
  console.log('Phones registered:', Object.keys(tokensByWho).map((w) => w + ' ' + tokensByWho[w].length).join(', ') || 'none');

  // 1. Outbox messages from the app.
  const outbox = [];
  (await db.collection('outbox').get()).forEach((d) => outbox.push({ ref: d.ref, ...d.data() }));
  outbox.sort((a, b) => (a.at || 0) - (b.at || 0));
  const byTo = {};
  outbox.forEach((m) => { if (WHO[m.to]) (byTo[m.to] = byTo[m.to] || []).push(m); });
  for (const to of Object.keys(byTo)) {
    const list = byTo[to];
    if (list.length > 4) {
      // A burst of changes: one summary instead of a stream of buzzes.
      const from = WHO[list[0].from] || 'The other calendar';
      await sendTo(db, tokensByWho, to, { title: list.length + ' updates from ' + from, body: list.slice(-3).map((m) => m.title).join(' · ') + ' …', tag: 'summary' });
    } else {
      for (const m of list) await sendTo(db, tokensByWho, to, { title: m.title, body: m.body, e: m.e });
    }
    console.log('Outbox: sent', list.length, 'to', to);
  }
  // Clear the outbox (including anything for a phone with no notifications turned on).
  await Promise.all(outbox.map((m) => m.ref.delete()));

  // 2. Reminders.
  const entries = [];
  (await db.collection('entries').get()).forEach((d) => entries.push({ id: d.id, ...d.data() }));
  let sent = 0;
  const upto = addDays(localDate(now), 9);   // far enough ahead for "1 week before"
  for (const base of entries) {
   // A repeating entry reminds on every date, even if an earlier one wasn't ticked.
   for (const day of (base.kind === 'date' && base.start && !base.done ? occurrences(base, upto) : [base.start])) {
    const e = day === base.start ? base : Object.assign({}, base, { start: day, end: base.end ? addDays(day, Math.round((Date.parse(base.end) - Date.parse(base.start)) / 864e5)) : undefined });
    // Reminders now due (and not more than 3 hours late).
    const dueNow = reminderTimes(e).filter((r) => r.due <= now && r.due >= now - LOOKBACK_MIN * 60000);
    if (!dueNow.length) continue;
    for (const who of recipients(e, entries)) {
      const pending = [];
      for (const r of dueNow) {
        const ref = db.collection('sent').doc(e.id + '_' + who + '_' + r.due);
        if (!(await ref.get()).exists) pending.push({ r, ref });
      }
      if (!pending.length) continue;
      // If several have piled up (the sender was slow), send only the latest and mark the rest done.
      const last = pending[pending.length - 1];
      const t = reminderText(e, now, last.r.due);
      await sendTo(db, tokensByWho, who, { title: t.title, body: t.body, e: e.id, tag: 'r-' + e.id });
      for (const p of pending) await p.ref.set({ at: now, entry: e.id, who });
      sent++;
    }
   }
  }
  console.log('Reminders sent:', sent);

  // Tidy the "already sent" list after 30 days.
  const old = await db.collection('sent').where('at', '<', now - 30 * 864e5).get();
  await Promise.all(old.docs.map((d) => d.ref.delete()));
}

module.exports = { reminderTime, reminderTimes, reminderText, localToEpoch, recipients, occurrences, addMonthsClamp };

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
}
