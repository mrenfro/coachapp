// Proof — self-hosted server: accounts, coach data, client check-in links, photo storage.
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const FILES_DIR = path.join(DATA_DIR, 'files');
const WEB_DIR = path.join(__dirname, '..', 'web');
const ORIGINS = (process.env.CORS_ORIGINS || 'capacitor://localhost,http://localhost,https://localhost')
  .split(',').map(s => s.trim()).filter(Boolean);
const SESSION_DAYS = 60;
const PUBLIC_URL = String(process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const APP_NAME = process.env.APP_NAME || 'Proof';
const TRIAL_DAYS = Math.max(0, +(process.env.TRIAL_DAYS ?? 14));
const EMAIL = { provider: (process.env.EMAIL_PROVIDER || 'console').toLowerCase(), key: process.env.EMAIL_API_KEY || '', from: process.env.EMAIL_FROM || '' };
const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';
const stripe = STRIPE_KEY ? require('stripe')(STRIPE_KEY) : null;
const PRICES = [['monthly', process.env.STRIPE_PRICE_MONTHLY], ['yearly', process.env.STRIPE_PRICE_YEARLY]].filter(p => p[1]);
if (!process.env.PUBLIC_URL) console.warn('PUBLIC_URL is not set: password-reset and payment links will point at ' + PUBLIC_URL);
if (stripe && !PRICES.length) console.warn('STRIPE_SECRET_KEY is set but no STRIPE_PRICE_MONTHLY / STRIPE_PRICE_YEARLY: nobody can subscribe.');

fs.mkdirSync(FILES_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'proof.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS coach_state(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, json TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS codes(code TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS client_meta(code TEXT PRIMARY KEY REFERENCES codes(code) ON DELETE CASCADE, name TEXT, unit TEXT, share INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS submissions(id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES codes(code) ON DELETE CASCADE, date TEXT NOT NULL, weight REAL NOT NULL, workouts INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', photo TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sub_code ON submissions(code);
CREATE TABLE IF NOT EXISTS resets(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS files(name TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, code TEXT REFERENCES codes(code) ON DELETE CASCADE, created TEXT NOT NULL);
`);
// Billing columns (added in v1.1; safe to run on an existing database).
const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
for (const [c, t] of [['stripe_customer', 'TEXT'], ['sub_id', 'TEXT'], ['sub_status', 'TEXT'], ['plan', 'TEXT'], ['period_end', 'INTEGER'], ['cancel_at_end', 'INTEGER']])
  if (!cols.includes(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} ${t}`);

const now = () => new Date().toISOString();
const rid = (n = 16) => crypto.randomBytes(n).toString('base64url');
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isCode = s => typeof s === 'string' && /^[A-Za-z0-9_-]{12,64}$/.test(s);
const isFileUrl = s => typeof s === 'string' && /^\/files\/[A-Za-z0-9_-]{16,64}\.(jpg|png|webp)$/.test(s);
const str = (s, max) => String(s ?? '').slice(0, max);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security headers + CORS for the native apps.
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  });
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) {
    res.set({ 'Access-Control-Allow-Origin': o, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});

// Very small rate limiter (per IP, per bucket).
const hits = new Map();
function limit(bucket, max, windowMs) {
  return (req, res, next) => {
    const k = bucket + req.ip, t = Date.now();
    const h = (hits.get(k) || []).filter(x => t - x < windowMs);
    if (h.length >= max) return res.status(429).json({ error: 'Too many attempts. Try again in a minute.' });
    h.push(t); hits.set(k, h); next();
  };
}
setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (!v.some(x => t - x < 3600e3)) hits.delete(k); }, 600e3).unref();

const json = express.json({ limit: '2mb' });
const raw = express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '8mb' });

function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const s = m && db.prepare('SELECT user_id, created FROM sessions WHERE token=?').get(m[1]);
  if (!s || Date.now() - s.created > SESSION_DAYS * 864e5) return res.status(401).json({ error: 'Please sign in.' });
  req.uid = s.user_id; req.token = m[1]; next();
}
function newSession(uid) { const token = rid(32); db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, uid, Date.now()); return token; }
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');

/* ---------- email ---------- */
async function sendEmail(to, subject, text, html) {
  const { provider, key, from } = EMAIL;
  if (provider === 'resend') {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ from, to: [to], subject, text, html }) });
    if (!r.ok) throw new Error('Resend ' + r.status + ' ' + await r.text());
  } else if (provider === 'postmark') {
    const r = await fetch('https://api.postmarkapp.com/email', { method: 'POST', headers: { 'X-Postmark-Server-Token': key, Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ From: from, To: to, Subject: subject, TextBody: text, HtmlBody: html, MessageStream: 'outbound' }) });
    if (!r.ok) throw new Error('Postmark ' + r.status + ' ' + await r.text());
  } else {
    console.log(`\n[email: not sent, EMAIL_PROVIDER=console]\nTo: ${to}\nSubject: ${subject}\n${text}\n`);
  }
}
const escH = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- billing ---------- */
const ACTIVE = ['active', 'trialing', 'past_due'];
let priceCache = null, priceAt = 0;
async function plans() {
  if (!stripe) return [];
  if (priceCache && Date.now() - priceAt < 3600e3) return priceCache;
  const out = [];
  for (const [id, price] of PRICES) {
    try { const p = await stripe.prices.retrieve(price); out.push({ id, amount: p.unit_amount, currency: p.currency, interval: p.recurring ? p.recurring.interval : null }); }
    catch (e) { console.error('Stripe price ' + price + ': ' + e.message); }
  }
  if (out.length === PRICES.length) { priceCache = out; priceAt = Date.now(); }
  return out;
}
function billingOf(u) {
  if (!stripe) return { enabled: false, active: true };
  const trialEnds = new Date(u.created).getTime() + TRIAL_DAYS * 864e5;
  const subscribed = ACTIVE.includes(u.sub_status);
  return {
    enabled: true, subscribed, active: subscribed || Date.now() < trialEnds,
    status: u.sub_status || 'none', plan: u.plan || null, trialEndsAt: new Date(trialEnds).toISOString(),
    periodEnd: u.period_end ? new Date(u.period_end * 1000).toISOString() : null, cancelAtPeriodEnd: !!u.cancel_at_end, hasCustomer: !!u.stripe_customer,
  };
}
const userRow = id => db.prepare('SELECT * FROM users WHERE id=?').get(id);
// Blocks changes (not reading) once the trial is over and there is no active subscription.
function paid(req, res, next) {
  if (!stripe || billingOf(userRow(req.uid)).active) return next();
  res.status(402).json({ error: 'Your free trial has ended. Choose a plan to keep editing.', code: 'payment_required' });
}
function applySubscription(sub) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  const priceId = item && item.price && item.price.id;
  const plan = (PRICES.find(p => p[1] === priceId) || [null])[0];
  const end = sub.current_period_end || (item && item.current_period_end) || null;
  const customer = typeof sub.customer === 'string' ? sub.customer : sub.customer && sub.customer.id;
  const r = db.prepare('UPDATE users SET sub_id=?, sub_status=?, plan=?, period_end=?, cancel_at_end=? WHERE stripe_customer=?')
    .run(sub.id, sub.status, plan, end, sub.cancel_at_period_end ? 1 : 0, customer);
  if (!r.changes && sub.metadata && sub.metadata.user_id)
    db.prepare('UPDATE users SET stripe_customer=?, sub_id=?, sub_status=?, plan=?, period_end=?, cancel_at_end=? WHERE id=?')
      .run(customer, sub.id, sub.status, plan, end, sub.cancel_at_period_end ? 1 : 0, sub.metadata.user_id);
}

/* ---------- Stripe webhook ---------- */
app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  if (!stripe) return res.sendStatus(404);
  let ev;
  try { ev = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET || ''); }
  catch (e) { return res.status(400).send('Bad signature'); }
  try {
    const o = ev.data.object;
    if (ev.type === 'checkout.session.completed' && o.mode === 'subscription' && o.subscription) {
      if (o.client_reference_id && o.customer) db.prepare('UPDATE users SET stripe_customer=? WHERE id=? AND (stripe_customer IS NULL OR stripe_customer=?)').run(o.customer, o.client_reference_id, o.customer);
      applySubscription(await stripe.subscriptions.retrieve(o.subscription));
    } else if (/^customer\.subscription\.(created|updated|deleted|paused|resumed)$/.test(ev.type)) {
      applySubscription(o);
    }
    res.json({ received: true });
  } catch (e) { console.error('Webhook ' + ev.type + ': ' + e.message); res.status(500).send('Webhook error'); }
});

/* ---------- accounts ---------- */
app.post('/api/auth/signup', limit('auth', 10, 60e3), json, (req, res) => {
  req.body = req.body || {};
  const email = str(req.body.email, 200).trim().toLowerCase(), pw = String(req.body.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (pw.length < 8) return res.status(400).json({ error: 'Use a password of at least 8 characters.' });
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return res.status(409).json({ error: 'That email already has an account. Sign in instead.' });
  const id = rid(12);
  db.prepare('INSERT INTO users(id, email, pass, created) VALUES(?,?,?,?)').run(id, email, bcrypt.hashSync(pw, 11), now());
  res.json({ token: newSession(id), email });
});
app.post('/api/auth/login', limit('auth', 10, 60e3), json, (req, res) => {
  req.body = req.body || {};
  const email = str(req.body.email, 200).trim().toLowerCase();
  const u = db.prepare('SELECT id, pass FROM users WHERE email=?').get(email);
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.pass)) return res.status(401).json({ error: 'Email or password is wrong.' });
  res.json({ token: newSession(u.id), email });
});
app.post('/api/auth/logout', auth, (req, res) => { db.prepare('DELETE FROM sessions WHERE token=?').run(req.token); res.json({ ok: true }); });
app.get('/api/me', auth, async (req, res) => { const u = userRow(req.uid); res.json({ email: u.email, billing: { ...billingOf(u), plans: await plans() } }); });

/* ---------- password reset ---------- */
app.post('/api/auth/forgot', limit('forgot', 5, 60e3), json, async (req, res) => {
  const email = str((req.body || {}).email, 200).trim().toLowerCase();
  const u = email && db.prepare('SELECT id FROM users WHERE email=?').get(email);
  // Same answer whether or not the account exists, so emails can't be probed.
  res.json({ ok: true });
  if (!u) return;
  const token = rid(32);
  db.prepare('DELETE FROM resets WHERE user_id=? OR expires<?').run(u.id, Date.now());
  db.prepare('INSERT INTO resets VALUES(?,?,?)').run(sha(token), u.id, Date.now() + 3600e3);
  const link = `${PUBLIC_URL}/#reset-${token}`;
  try {
    await sendEmail(email, `Reset your ${APP_NAME} password`,
      `Someone asked to reset the password for your ${APP_NAME} account.\n\nChoose a new password here (the link works for 1 hour, once):\n${link}\n\nIf this wasn't you, ignore this email. Your password stays the same.`,
      `<p>Someone asked to reset the password for your ${escH(APP_NAME)} account.</p><p><a href="${escH(link)}" style="display:inline-block;background:#2456c7;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">Choose a new password</a></p><p>The link works once, for 1 hour. If this wasn't you, ignore this email. Your password stays the same.</p>`);
  } catch (e) { console.error('Reset email failed: ' + e.message); }
});
app.post('/api/auth/reset', limit('auth', 10, 60e3), json, (req, res) => {
  const b = req.body || {}, pw = String(b.password || '');
  const r = typeof b.token === 'string' && db.prepare('SELECT user_id, expires FROM resets WHERE hash=?').get(sha(b.token));
  if (!r || r.expires < Date.now()) return res.status(400).json({ error: 'This reset link has expired or was already used. Ask for a new one.' });
  if (pw.length < 8) return res.status(400).json({ error: 'Use a password of at least 8 characters.' });
  db.transaction(() => {
    db.prepare('UPDATE users SET pass=? WHERE id=?').run(bcrypt.hashSync(pw, 11), r.user_id);
    db.prepare('DELETE FROM resets WHERE user_id=?').run(r.user_id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(r.user_id);
  })();
  res.json({ token: newSession(r.user_id), email: userRow(r.user_id).email });
});

/* ---------- payments (Stripe Checkout + Customer Portal) ---------- */
app.post('/api/billing/checkout', auth, limit('bill', 20, 60e3), json, async (req, res) => {
  if (!stripe) return res.status(404).json({ error: 'Payments are not set up on this server.' });
  const price = (PRICES.find(p => p[0] === (req.body || {}).plan) || [])[1];
  if (!price) return res.status(400).json({ error: 'Pick a plan.' });
  const u = userRow(req.uid);
  if (ACTIVE.includes(u.sub_status)) return res.status(409).json({ error: 'You already have a plan. Use Manage billing to change it.' });
  try {
    let customer = u.stripe_customer;
    if (!customer) {
      customer = (await stripe.customers.create({ email: u.email, metadata: { user_id: u.id } })).id;
      db.prepare('UPDATE users SET stripe_customer=? WHERE id=?').run(customer, u.id);
    }
    const s = await stripe.checkout.sessions.create({
      mode: 'subscription', customer, client_reference_id: u.id,
      line_items: [{ price, quantity: 1 }], allow_promotion_codes: true,
      subscription_data: { metadata: { user_id: u.id } },
      success_url: `${PUBLIC_URL}/#billing-success`, cancel_url: `${PUBLIC_URL}/#account`,
    });
    res.json({ url: s.url });
  } catch (e) { console.error('Checkout: ' + e.message); res.status(502).json({ error: 'Payments are unavailable right now. Try again shortly.' }); }
});
app.post('/api/billing/portal', auth, limit('bill', 20, 60e3), async (req, res) => {
  const u = userRow(req.uid);
  if (!stripe || !u.stripe_customer) return res.status(400).json({ error: 'No billing account yet.' });
  try { res.json({ url: (await stripe.billingPortal.sessions.create({ customer: u.stripe_customer, return_url: `${PUBLIC_URL}/#account` })).url }); }
  catch (e) { console.error('Portal: ' + e.message); res.status(502).json({ error: 'Billing is unavailable right now. Try again shortly.' }); }
});
app.post('/api/me/password', auth, limit('auth', 10, 60e3), json, (req, res) => {
  req.body = req.body || {};
  const u = db.prepare('SELECT pass FROM users WHERE id=?').get(req.uid);
  if (!bcrypt.compareSync(String(req.body.current || ''), u.pass)) return res.status(401).json({ error: 'Current password is wrong.' });
  if (String(req.body.next || '').length < 8) return res.status(400).json({ error: 'Use at least 8 characters.' });
  db.prepare('UPDATE users SET pass=? WHERE id=?').run(bcrypt.hashSync(String(req.body.next), 11), req.uid);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(req.uid, req.token);
  res.json({ ok: true });
});
// Account deletion (required by Apple and Google for apps with sign-up).
app.delete('/api/me', auth, async (req, res) => {
  const u = userRow(req.uid);
  if (stripe && u.sub_id && ACTIVE.includes(u.sub_status)) {
    try { await stripe.subscriptions.cancel(u.sub_id); }
    catch (e) { console.error('Cancel on delete: ' + e.message); return res.status(502).json({ error: 'Could not cancel your subscription. Try again, or cancel it from Manage billing first.' }); }
  }
  const names = db.prepare('SELECT name FROM files WHERE user_id=? OR code IN (SELECT code FROM codes WHERE user_id=?)').all(req.uid, req.uid);
  db.prepare('DELETE FROM users WHERE id=?').run(req.uid);
  for (const f of names) fs.rm(path.join(FILES_DIR, f.name), () => {});
  res.json({ ok: true });
});

/* ---------- coach data ---------- */
function submissionsFor(uid) {
  const metas = db.prepare('SELECT c.code, m.name, m.unit, m.share FROM codes c LEFT JOIN client_meta m ON m.code=c.code WHERE c.user_id=?').all(uid);
  const q = db.prepare('SELECT id, date, weight, workouts, note, photo FROM submissions WHERE code=? ORDER BY date');
  return metas.map(m => ({ code: m.code, name: m.name || '', unit: m.unit || 'lb', share: !!m.share, checkins: q.all(m.code) })).filter(s => s.checkins.length || s.share);
}
app.get('/api/coach', auth, (req, res) => {
  const r = db.prepare('SELECT json, updated FROM coach_state WHERE user_id=?').get(req.uid);
  res.json({ state: r ? JSON.parse(r.json) : null, updated: r ? r.updated : null, submissions: submissionsFor(req.uid) });
});
app.get('/api/coach/submissions', auth, (req, res) => res.json({ submissions: submissionsFor(req.uid) }));
app.put('/api/coach', auth, paid, json, (req, res) => {
  const s = req.body && req.body.state;
  if (!s || typeof s !== 'object' || !Array.isArray(s.clients)) return res.status(400).json({ error: 'Bad data.' });
  const codes = s.clients.map(c => c && c.code).filter(isCode);
  if (codes.length && db.prepare('SELECT code FROM codes WHERE code IN (' + codes.map(() => '?').join(',') + ') AND user_id<>?').all(...codes, req.uid).length) return res.status(409).json({ error: 'Client link clash. Reload and try again.' });
  const t = now();
  db.transaction(() => {
    db.prepare('INSERT INTO coach_state VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET json=excluded.json, updated=excluded.updated').run(req.uid, JSON.stringify(s), t);
    const old = db.prepare('SELECT code FROM codes WHERE user_id=?').all(req.uid).map(r => r.code);
    for (const c of old) if (!codes.includes(c)) db.prepare('DELETE FROM codes WHERE code=?').run(c);
    for (const c of codes) db.prepare('INSERT OR IGNORE INTO codes VALUES(?,?)').run(c, req.uid);
  })();
  res.json({ ok: true, updated: t });
});

/* ---------- photos ---------- */
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
function saveFile(req, owner) {
  const ext = EXT[req.headers['content-type']];
  if (!ext || !Buffer.isBuffer(req.body) || !req.body.length) return null;
  const name = rid(18) + '.' + ext;
  fs.writeFileSync(path.join(FILES_DIR, name), req.body);
  db.prepare('INSERT INTO files VALUES(?,?,?,?)').run(name, owner.uid || null, owner.code || null, now());
  return '/files/' + name;
}
app.post('/api/uploads', auth, paid, limit('up', 60, 60e3), raw, (req, res) => {
  const url = saveFile(req, { uid: req.uid });
  url ? res.json({ url }) : res.status(400).json({ error: 'Send a JPEG, PNG or WebP image.' });
});
// File names are long random ids; anyone holding the link can view the photo.
app.use('/files', (req, res, next) => { res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'private, max-age=31536000, immutable' }); next(); },
  express.static(FILES_DIR, { index: false, dotfiles: 'deny' }));

/* ---------- client check-in links (no account needed) ---------- */
function joinCtx(req, res) {
  const code = req.params.code;
  const row = isCode(code) && db.prepare('SELECT user_id FROM codes WHERE code=?').get(code);
  if (!row) { res.status(404).json({ error: 'This check-in link is not active. Ask your coach for a new one.' }); return null; }
  return { code, uid: row.user_id };
}
app.get('/api/join/:code', limit('join', 120, 60e3), (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const st = db.prepare('SELECT json FROM coach_state WHERE user_id=?').get(c.uid);
  const s = st ? JSON.parse(st.json) : {};
  const b = s.brand || {};
  const client = (s.clients || []).find(x => x.code === c.code) || {};
  const m = db.prepare('SELECT name, unit, share FROM client_meta WHERE code=?').get(c.code) || {};
  res.json({
    brand: { name: str(b.name, 80), handle: str(b.handle, 80), color: str(b.color, 7), accent: str(b.accent, 7) },
    me: { name: m.name || client.name || '', unit: m.unit || client.unit || 'lb', share: !!m.share },
    checkins: db.prepare('SELECT id, date, weight, workouts, note, photo FROM submissions WHERE code=? ORDER BY date').all(c.code),
  });
});
app.post('/api/join/:code/photo', limit('up', 30, 60e3), raw, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const url = saveFile(req, { code: c.code });
  url ? res.json({ url }) : res.status(400).json({ error: 'Send a JPEG, PNG or WebP image.' });
});
app.post('/api/join/:code/checkins', limit('join', 30, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const b = req.body || {}, w = +b.weight;
  if (!isDate(b.date) || !(w > 0 && w < 2000)) return res.status(400).json({ error: 'Check the date and weight.' });
  const photo = isFileUrl(b.photo) ? b.photo : '';
  db.prepare('INSERT INTO client_meta VALUES(?,?,?,?) ON CONFLICT(code) DO UPDATE SET name=excluded.name, unit=excluded.unit, share=excluded.share')
    .run(c.code, str(b.name, 80), b.unit === 'kg' ? 'kg' : 'lb', b.share ? 1 : 0);
  const id = rid(9);
  db.prepare('INSERT INTO submissions VALUES(?,?,?,?,?,?,?,?)').run(id, c.code, b.date, w, Math.max(0, Math.min(14, +b.workouts || 0)), str(b.note, 600), photo, now());
  res.json({ ok: true, id });
});
app.post('/api/join/:code/consent', limit('join', 30, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  db.prepare('INSERT INTO client_meta(code, share) VALUES(?,?) ON CONFLICT(code) DO UPDATE SET share=excluded.share').run(c.code, req.body && req.body.share ? 1 : 0);
  res.json({ ok: true });
});

/* ---------- web app ---------- */
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(express.static(WEB_DIR, { index: 'index.html', extensions: ['html'] }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => { console.error(err); res.status(err.status || 500).json({ error: err.status === 413 ? 'That file is too large.' : 'Something went wrong.' }); });

app.listen(PORT, () => console.log(`Proof running on http://localhost:${PORT}  (data in ${DATA_DIR})`));
