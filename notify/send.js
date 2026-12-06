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

/* ---------- reminders ---------- */
// When does this entry's reminder go off? Returns epoch ms, or null for no reminder.
// Choices (set per entry in the app): none, at, 15, 60, morning, daybefore.
// Default: 1 hour before if the entry has a time, otherwise 8am on the day.
function reminderTime(e) {
  if (e.kind !== 'date' || !e.start || e.done) return null;
  const choice = e.remind || (e.time ? '60' : 'morning');
  if (choice === 'none') return null;
  // An overnight entry marked "ends on this date, starts the day before" starts on the previous day.
  const startDay = (e.time && e.timeEnd && e.timeEnd <= e.time && e.span === 'prev') ? addDays(e.start, -1) : e.start;
  if (choice === 'morning') return localToEpoch(e.start, '08:00');
  if (choice === 'daybefore') return localToEpoch(addDays(startDay, -1), '18:00');
  if (!e.time) return localToEpoch(e.start, '08:00'); // "at / 15 / 60" with no time: fall back to 8am
  const start = localToEpoch(startDay, e.time);
  if (choice === 'at') return start;
  if (choice === '15') return start - 15 * 60000;
  return start - 60 * 60000;
}
function reminderText(e, now) {
  const startDay = (e.time && e.timeEnd && e.timeEnd <= e.time && e.span === 'prev') ? addDays(e.start, -1) : e.start;
  let when = niceDay(startDay, now) + (e.time ? ' at ' + e.time : '');
  if (e.end && e.end !== e.start) when += ' (until ' + niceDay(e.end, now).replace(/^Today$/, 'today').replace(/^Tomorrow$/, 'tomorrow') + ')';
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
  for (const e of entries) {
    const due = reminderTime(e);
    if (due === null || due > now || due < now - LOOKBACK_MIN * 60000) continue;
    for (const who of recipients(e, entries)) {
      const key = e.id + '_' + who + '_' + due;
      const ref = db.collection('sent').doc(key);
      if ((await ref.get()).exists) continue;
      const t = reminderText(e, now);
      await sendTo(db, tokensByWho, who, { title: t.title, body: t.body, e: e.id, tag: 'r-' + e.id });
      await ref.set({ at: now, entry: e.id, who });
      sent++;
    }
  }
  console.log('Reminders sent:', sent);

  // Tidy the "already sent" list after 30 days.
  const old = await db.collection('sent').where('at', '<', now - 30 * 864e5).get();
  await Promise.all(old.docs.map((d) => d.ref.delete()));
}

module.exports = { reminderTime, reminderText, localToEpoch, recipients };

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
}
