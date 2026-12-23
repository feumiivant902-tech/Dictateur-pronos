const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');
const PgSession = require('connect-pg-simple')(session);

if (!process.env.DATABASE_URL) {
  console.error('ERREUR : la variable DATABASE_URL manque. Ajoutez la chaîne Prisma Postgres dans Render > Environment.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'disable' ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000
});

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const CREDIT_PRICE = Math.max(1, Number(process.env.CREDIT_PRICE_XAF || 200));
const WA = process.env.WHATSAPP_NUMBER || '237687433745';
const adminEmail = (process.env.ADMIN_EMAIL || 'feumiivant902@gmail.com').trim().toLowerCase();
const adminPassword = process.env.ADMIN_PASSWORD;
const mailTransport = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    })
  : null;
const mailFrom = process.env.EMAIL_FROM || process.env.SMTP_USER || '';


const FOOTBALL_LEAGUES = [
  ['eng.1','Premier League'],['eng.2','Championship'],['esp.1','La Liga'],['esp.2','La Liga 2'],
  ['ger.1','Bundesliga'],['ger.2','2. Bundesliga'],['ita.1','Serie A'],['ita.2','Serie B'],
  ['fra.1','Ligue 1'],['fra.2','Ligue 2'],['por.1','Liga Portugal'],['ned.1','Eredivisie'],
  ['bel.1','Belgian Pro League'],['sco.1','Scottish Premiership'],['tur.1','Süper Lig'],
  ['uefa.champions','Ligue des champions'],['uefa.europa','Ligue Europa'],['uefa.europa.conf','Conference League'],['uefa.nations','Ligue des nations'],
  ['usa.1','MLS'],['mex.1','Liga MX'],['bra.1','Brasileirão'],['arg.1','Liga Profesional Argentine'],
  ['col.1','Liga Colombienne'],['chi.1','Primera División Chili'],['aus.1','A-League'],['jpn.1','J-League'],
  ['kor.1','K League'],['ksa.1','Saudi Pro League'],['egy.1','Premier League Égypte'],['rsa.1','Premier Soccer League'],['uefa.euro','Euro']
];
let fixturesCache = { expires: 0, data: [] };

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '30kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  store: new PgSession({ pool, tableName: 'user_sessions', createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'CHANGE_THIS_SESSION_SECRET_IN_RENDER',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 7 * 24 * 60 * 60 * 1000 }
}));
app.use(express.static(__dirname));

const user = (req, res, next) => req.session.user ? next() : res.status(401).json({ error: 'Connectez-vous.' });
const admin = (req, res, next) => req.session.user?.is_admin ? next() : res.status(403).json({ error: 'Accès administrateur refusé.' });

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      credits INTEGER NOT NULL DEFAULT 0,
      is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      premium_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;
    CREATE TABLE IF NOT EXISTS pending_email_verifications (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS tickets (
      id BIGSERIAL PRIMARY KEY,
      home TEXT NOT NULL,
      away TEXT NOT NULL,
      league TEXT NOT NULL,
      kickoff TIMESTAMPTZ,
      prediction TEXT NOT NULL,
      analysis TEXT DEFAULT '',
      is_premium BOOLEAN NOT NULL DEFAULT TRUE,
      is_montante BOOLEAN NOT NULL DEFAULT FALSE,
      status TEXT NOT NULL DEFAULT 'pending',
      result_status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS payments (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      method TEXT NOT NULL,
      reference TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS unlocks (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ticket_id BIGINT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, ticket_id)
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS premium_until TIMESTAMPTZ;
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS result_status TEXT NOT NULL DEFAULT 'pending';
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS is_montante BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  const existingAdmin = await pool.query('SELECT id FROM users WHERE is_admin = TRUE ORDER BY id LIMIT 1');
  const emailOwner = await pool.query('SELECT id, is_admin FROM users WHERE email = $1', [adminEmail]);
  if (emailOwner.rowCount && (!existingAdmin.rowCount || String(emailOwner.rows[0].id) !== String(existingAdmin.rows[0].id)) && !emailOwner.rows[0].is_admin) {
    throw new Error('ADMIN_EMAIL est déjà utilisé par un compte utilisateur. Choisissez une adresse libre ou vérifiez le compte existant.');
  }
  if (existingAdmin.rowCount) {
    if (adminPassword) {
      await pool.query('UPDATE users SET email=$1, password=$2 WHERE id=$3', [adminEmail, bcrypt.hashSync(adminPassword, 12), existingAdmin.rows[0].id]);
    } else {
      await pool.query('UPDATE users SET email=$1 WHERE id=$2', [adminEmail, existingAdmin.rows[0].id]);
    }
  } else if (!emailOwner.rowCount) {
    if (!adminPassword) throw new Error('Définissez ADMIN_PASSWORD dans les variables d’environnement Render avant le premier démarrage.');
    await pool.query('INSERT INTO users(name,email,password,is_admin) VALUES($1,$2,$3,TRUE)', ['Administrateur', adminEmail, bcrypt.hashSync(adminPassword, 12)]);
  }
}

function parseEspnEvents(json, fallbackLeague = 'Football') {
  return (json.events || []).map(event => {
    const comp = event.competitions?.[0];
    const teams = comp?.competitors || [];
    const home = teams.find(t => t.homeAway === 'home') || teams[0];
    const away = teams.find(t => t.homeAway === 'away') || teams[1];
    if (!home || !away) return null;
    const status = comp?.status?.type?.shortDetail || event.status?.type?.shortDetail || 'À venir';
    const d = event.date || comp?.date || null;
    let time = '';
    if (d) { try { time = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Africa/Douala', hour: '2-digit', minute: '2-digit' }).format(new Date(d)); } catch {} }
    const notes = comp?.notes || [];
    const league = event.league?.name || notes[0]?.headline || event.season?.name || json.leagues?.[0]?.name || fallbackLeague;
    return { id: String(event.id || `${league}-${d}-${home.team?.id}-${away.team?.id}`), league, home: home.team?.displayName || home.team?.name || 'Équipe', away: away.team?.displayName || away.team?.name || 'Équipe', date: d, time, status, dateLabel: d ? new Intl.DateTimeFormat('fr-FR', { timeZone: 'Africa/Douala', day: '2-digit', month: 'short' }).format(new Date(d)) : '', homeScore: home.score ?? null, awayScore: away.score ?? null };
  }).filter(Boolean);
}

app.get('/api/matches/today', async (req, res) => {
  if (Date.now() < fixturesCache.expires) return res.json({ matches: fixturesCache.data, updatedAt: new Date().toISOString(), source: 'ESPN' });
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const date = parts.find(p => p.type === 'year').value + parts.find(p => p.type === 'month').value + parts.find(p => p.type === 'day').value;
    let matches = [];
    try {
      const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${date}`, { headers: { 'User-Agent': 'DictateurPronos/1.0', 'Accept': 'application/json' }, signal: AbortSignal.timeout(12000) });
      if (response.ok) matches = parseEspnEvents(await response.json(), 'Football international');
    } catch (error) { console.warn('Flux mondial ESPN indisponible :', error.message); }
    if (!matches.length) {
      const responses = await Promise.allSettled(FOOTBALL_LEAGUES.map(async ([code, label]) => {
        const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${code}/scoreboard?dates=${date}`, { headers: { 'User-Agent': 'DictateurPronos/1.0', 'Accept': 'application/json' }, signal: AbortSignal.timeout(9000) });
        if (!response.ok) throw new Error(`ESPN ${response.status}`);
        return parseEspnEvents(await response.json(), label);
      }));
      if (!responses.some(r => r.status === 'fulfilled')) throw new Error('Toutes les sources de calendrier sont indisponibles.');
      matches = responses.flatMap(r => r.status === 'fulfilled' ? r.value : []);
    }
    const uniqueMatches = new Map();
    for (const match of matches) uniqueMatches.set(match.id, match);
    matches = [...uniqueMatches.values()].sort((a, b) => new Date(a.date) - new Date(b.date));
    fixturesCache = { expires: Date.now() + 5 * 60 * 1000, data: matches };
    res.json({ matches, updatedAt: new Date().toISOString(), source: 'ESPN' });
  } catch (error) {
    console.error('Erreur récupération matchs du jour:', error.message);
    res.status(502).json({ error: 'Programme momentanément indisponible.' });
  }
});

app.post('/api/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '') || (password || '').length < 8) {
    return res.status(400).json({ error: 'Nom, e-mail valide et mot de passe de 8 caractères minimum requis.' });
  }
  if (!mailTransport || !mailFrom) {
    return res.status(503).json({ error: 'La vérification par e-mail n’est pas encore configurée. Réessayez plus tard.' });
  }
  const cleanName = String(name).trim().slice(0, 80);
  const cleanEmail = String(email).trim().toLowerCase();
  if (!cleanName) return res.status(400).json({ error: 'Veuillez saisir votre nom.' });
  try {
    const existing = await pool.query('SELECT id FROM users WHERE email=$1', [cleanEmail]);
    if (existing.rowCount) return res.status(409).json({ error: 'Cette adresse e-mail est déjà utilisée.' });

    const pending = await pool.query('SELECT last_sent_at FROM pending_email_verifications WHERE email=$1', [cleanEmail]);
    if (pending.rowCount && Date.now() - new Date(pending.rows[0].last_sent_at).getTime() < 60000) {
      return res.status(429).json({ error: 'Attendez une minute avant de demander un nouveau code.' });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = await bcrypt.hash(code, 10);
    const passwordHash = await bcrypt.hash(String(password), 12);
    await pool.query(`
      INSERT INTO pending_email_verifications(email,name,password_hash,code_hash,expires_at,last_sent_at,attempts)
      VALUES($1,$2,$3,$4,NOW()+INTERVAL '10 minutes',NOW(),0)
      ON CONFLICT(email) DO UPDATE SET name=EXCLUDED.name,password_hash=EXCLUDED.password_hash,
        code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,last_sent_at=NOW(),attempts=0
    `, [cleanEmail, cleanName, passwordHash, codeHash]);

    try {
      await mailTransport.sendMail({
        from: { name: 'DICTATEUR PRONOS', address: mailFrom },
        to: cleanEmail,
        subject: 'Votre code de vérification — DICTATEUR PRONOS',
        text: `Bonjour ${cleanName},\n\nVotre code de vérification DICTATEUR PRONOS est : ${code}\n\nCe code expire dans 10 minutes. Ne le partagez avec personne.\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail.`,
        html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:28px;background:#0b1527;color:#f4f7ff;border-radius:16px"><h2 style="color:#e8c66b">DICTATEUR PRONOS</h2><p>Bonjour ${cleanName.replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))},</p><p>Voici votre code de vérification :</p><div style="font-size:32px;font-weight:bold;letter-spacing:8px;color:#62eaff;padding:18px;text-align:center;background:#14243b;border-radius:12px">${code}</div><p>Ce code expire dans <b>10 minutes</b>. Ne le partagez avec personne.</p><p style="color:#9aabc4;font-size:12px">Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail.</p></div>`
      });
    } catch (mailError) {
      console.error('Erreur envoi code e-mail:', mailError.message);
      await pool.query('DELETE FROM pending_email_verifications WHERE email=$1', [cleanEmail]);
      return res.status(502).json({ error: 'Impossible d’envoyer le code à cette adresse. Vérifiez l’adresse ou réessayez plus tard.' });
    }
    res.json({ ok: true, verificationRequired: true, email: cleanEmail, message: 'Un code de vérification a été envoyé à votre adresse e-mail.' });
  } catch (error) {
    console.error('Erreur inscription:', error);
    res.status(500).json({ error: 'Erreur lors de la préparation de votre inscription.' });
  }
});

app.post('/api/verify-email', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const code = String(req.body.code || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Saisissez l’adresse e-mail et le code à 6 chiffres.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pending = await client.query('SELECT * FROM pending_email_verifications WHERE email=$1 FOR UPDATE', [email]);
    if (!pending.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Aucune inscription en attente pour cette adresse. Recommencez l’inscription.' });
    }
    const p = pending.rows[0];
    if (new Date(p.expires_at).getTime() < Date.now()) {
      await client.query('DELETE FROM pending_email_verifications WHERE email=$1', [email]);
      await client.query('COMMIT');
      return res.status(410).json({ error: 'Le code a expiré. Recommencez l’inscription pour recevoir un nouveau code.' });
    }
    if (p.attempts >= 5) {
      await client.query('DELETE FROM pending_email_verifications WHERE email=$1', [email]);
      await client.query('COMMIT');
      return res.status(429).json({ error: 'Trop de tentatives. Recommencez l’inscription pour recevoir un nouveau code.' });
    }
    if (!await bcrypt.compare(code, p.code_hash)) {
      await client.query('UPDATE pending_email_verifications SET attempts=attempts+1 WHERE email=$1', [email]);
      await client.query('COMMIT');
      return res.status(400).json({ error: `Code incorrect. ${4 - Number(p.attempts)} tentative(s) restante(s).` });
    }
    const created = await client.query(
      'INSERT INTO users(name,email,password,credits,email_verified) VALUES($1,$2,$3,3,TRUE) RETURNING id,name,email,is_admin',
      [p.name, p.email, p.password_hash]
    );
    await client.query('DELETE FROM pending_email_verifications WHERE email=$1', [email]);
    await client.query('COMMIT');
    const u = created.rows[0];
    req.session.user = { id: Number(u.id), name: u.name, email: u.email, is_admin: !!u.is_admin };
    req.session.save(err => err
      ? res.status(500).json({ error: 'Compte vérifié, mais impossible d’ouvrir la session. Connectez-vous normalement.' })
      : res.json({ ok: true, user: req.session.user }));
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') return res.status(409).json({ error: 'Cette adresse e-mail est déjà utilisée.' });
    console.error('Erreur vérification e-mail:', error);
    res.status(500).json({ error: 'Impossible de vérifier le code.' });
  } finally {
    client.release();
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM users WHERE email=$1', [String(req.body.email || '').trim().toLowerCase()]);
    const u = result.rows[0];
    if (!u || !bcrypt.compareSync(req.body.password || '', u.password)) return res.status(401).json({ error: 'Identifiants incorrects.' });
    req.session.user = { id: Number(u.id), name: u.name, email: u.email, is_admin: !!u.is_admin };
    req.session.save(err => err ? res.status(500).json({ error: 'Impossible d’ouvrir la session. Réessayez.' }) : res.json({ ok: true, user: req.session.user }));
  } catch (error) { console.error('Erreur connexion:', error); res.status(500).json({ error: 'Erreur de connexion.' }); }
});
app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get('/api/me', async (req, res) => {
  if (!req.session.user) return res.json({ user: null });
  try {
    const result = await pool.query("SELECT id,name,email,credits,is_admin,premium_until,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS created_at FROM users WHERE id=$1", [req.session.user.id]);
    res.json({ user: result.rows[0] || null });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger le compte.' }); }
});

app.get('/api/tickets', async (req, res) => {
  try {
    const u = req.session.user;
    const isAdmin = !!u?.is_admin;
    const uid = u?.id || 0;
    const result = await pool.query(`
      SELECT t.*,
        CASE WHEN t.is_montante THEN ($1::boolean OR EXISTS(SELECT 1 FROM users pu WHERE pu.id=$2 AND pu.premium_until>NOW()))
             WHEN NOT t.is_premium OR $1::boolean OR EXISTS(SELECT 1 FROM unlocks x WHERE x.user_id=$2 AND x.ticket_id=t.id)
                  OR EXISTS(SELECT 1 FROM users pu WHERE pu.id=$2 AND pu.premium_until>NOW()) THEN TRUE ELSE FALSE END AS unlocked
      FROM tickets t
      WHERE t.status='published' AND (NOT t.is_montante OR $1::boolean OR EXISTS(SELECT 1 FROM users mu WHERE mu.id=$2 AND mu.premium_until>NOW()))
      ORDER BY t.id DESC`, [isAdmin, uid]);
    res.json({ tickets: result.rows.map(t => ({ ...t, id: Number(t.id), prediction: t.unlocked ? t.prediction : null, analysis: t.unlocked ? t.analysis : null })) });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger les pronostics.' }); }
});

app.post('/api/payments', user, async (req, res) => {
  try {
    const { kind, quantity, method, reference } = req.body;
    const q = Math.max(1, Math.min(100, Number(quantity) || 1));
    if (!['credits', 'subscription'].includes(kind) || !['Orange Money', 'MTN Mobile Money'].includes(method)) return res.status(400).json({ error: 'Demande de paiement invalide.' });
    const amount = kind === 'credits' ? q * CREDIT_PRICE : 1000;
    const result = await pool.query('INSERT INTO payments(user_id,kind,quantity,amount,method,reference) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [req.session.user.id, kind, q, amount, method, (reference || '').slice(0, 100)]);
    res.json({ ok: true, paymentId: Number(result.rows[0].id), amount, whatsapp: WA, email: req.session.user.email, name: req.session.user.name });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible d’enregistrer la demande.' }); }
});

app.post('/api/tickets/:id/unlock', user, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    await client.query('BEGIN');
    const ticket = await client.query("SELECT * FROM tickets WHERE id=$1 AND status='published' AND is_premium=TRUE AND is_montante=FALSE FOR UPDATE", [id]);
    if (!ticket.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Ticket introuvable.' }); }
    const already = await client.query('SELECT 1 FROM unlocks WHERE user_id=$1 AND ticket_id=$2', [req.session.user.id, id]);
    if (already.rowCount) { await client.query('COMMIT'); return res.json({ ok: true }); }
    const premium = await client.query('SELECT 1 FROM users WHERE id=$1 AND premium_until>NOW()', [req.session.user.id]);
    if (!premium.rowCount) {
      const debit = await client.query('UPDATE users SET credits=credits-1 WHERE id=$1 AND credits>=1', [req.session.user.id]);
      if (debit.rowCount === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Crédit insuffisant.' }); }
    }
    await client.query('INSERT INTO unlocks(user_id,ticket_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.session.user.id, id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) { await client.query('ROLLBACK'); console.error(error); res.status(500).json({ error: 'Impossible de débloquer ce ticket.' }); }
  finally { client.release(); }
});

app.get('/api/admin/summary', admin, async (req, res) => {
  try {
    const [users, pending, tickets, payments] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM users WHERE is_admin=FALSE'),
      pool.query("SELECT COUNT(*)::int AS n FROM payments WHERE status='pending'"),
      pool.query('SELECT COUNT(*)::int AS n FROM tickets'),
      pool.query('SELECT * FROM payments ORDER BY id DESC LIMIT 30')
    ]);
    res.json({ users: users.rows[0].n, pending: pending.rows[0].n, tickets: tickets.rows[0].n, payments: payments.rows });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger le tableau de bord.' }); }
});

app.post('/api/admin/tickets', admin, async (req, res) => {
  try {
    const { home, away, league, kickoff, prediction, analysis, is_premium, is_montante } = req.body;
    if (!home || !away || !league || !prediction) return res.status(400).json({ error: 'Tous les champs obligatoires doivent être remplis.' });
    const montante = !!is_montante;
    const result = await pool.query(`INSERT INTO tickets(home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'published') RETURNING id`, [String(home).trim(), String(away).trim(), String(league).trim(), kickoff || null, String(prediction).trim(), analysis || '', montante ? true : !!is_premium, montante]);
    res.json({ ok: true, id: Number(result.rows[0].id) });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de publier le pronostic.' }); }
});
app.get('/api/admin/tickets', admin, async (req, res) => {
  try { const r = await pool.query("SELECT id,home,away,league,kickoff,is_premium,is_montante,result_status FROM tickets WHERE status='published' ORDER BY id DESC"); res.json({ tickets: r.rows }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger les pronostics.' }); }
});
app.post('/api/admin/tickets/:id/result', admin, async (req, res) => {
  try {
    const result = req.body.result_status;
    if (!['pending', 'won', 'lost'].includes(result)) return res.status(400).json({ error: 'Résultat invalide.' });
    const r = await pool.query("UPDATE tickets SET result_status=$1 WHERE id=$2 AND status='published'", [result, Number(req.params.id)]);
    if (!r.rowCount) return res.status(404).json({ error: 'Pronostic introuvable.' });
    res.json({ ok: true });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de modifier le résultat.' }); }
});
app.post('/api/admin/users/grant', admin, async (req, res) => {
  const client = await pool.connect();
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const credits = Math.max(0, Math.min(10000, Number(req.body.credits) || 0));
    const subscriptionDays = Math.max(0, Math.min(3650, Number(req.body.subscription_days) || 0));
    if (!credits && !subscriptionDays) return res.status(400).json({ error: 'Indiquez des crédits ou une durée Premium.' });
    await client.query('BEGIN');
    const found = await client.query('SELECT id FROM users WHERE email=$1 AND is_admin=FALSE FOR UPDATE', [email]);
    if (!found.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Aucun utilisateur trouvé avec cet e-mail.' }); }
    const id = found.rows[0].id;
    if (credits) await client.query('UPDATE users SET credits=credits+$1 WHERE id=$2', [credits, id]);
    if (subscriptionDays) await client.query("UPDATE users SET premium_until=GREATEST(COALESCE(premium_until,NOW()),NOW()) + ($1 * INTERVAL '1 day') WHERE id=$2", [subscriptionDays, id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) { await client.query('ROLLBACK'); console.error(error); res.status(500).json({ error: 'Impossible d’attribuer les crédits ou le Premium.' }); }
  finally { client.release(); }
});
app.get('/api/admin/users', admin, async (req, res) => {
  try { const r = await pool.query('SELECT id,name,email,credits,is_admin,premium_until,created_at FROM users WHERE is_admin=FALSE ORDER BY id DESC'); res.json({ users: r.rows }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger les utilisateurs.' }); }
});
app.get('/api/admin/payments', admin, async (req, res) => {
  try {
    const r = await pool.query(`SELECT p.*,u.name AS user_name,u.email AS user_email FROM payments p LEFT JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 200`);
    res.json({ payments: r.rows });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger les paiements.' }); }
});
app.delete('/api/admin/tickets/:id', admin, async (req, res) => {
  try { await pool.query('DELETE FROM tickets WHERE id=$1', [Number(req.params.id)]); res.json({ ok: true }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de supprimer le pronostic.' }); }
});
app.post('/api/admin/payments/:id/approve', admin, async (req, res) => {
  try {
    const r = await pool.query("UPDATE payments SET status='approved' WHERE id=$1 AND status='pending'", [Number(req.params.id)]);
    if (!r.rowCount) return res.status(404).json({ error: 'Demande en attente introuvable.' });
    res.json({ ok: true });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de traiter la demande.' }); }
});
app.post('/api/admin/payments/:id/reject', admin, async (req, res) => {
  try { await pool.query("UPDATE payments SET status='rejected' WHERE id=$1 AND status='pending'", [Number(req.params.id)]); res.json({ ok: true }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de refuser la demande.' }); }
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

(async () => {
  try {
    await initDatabase();
    app.listen(PORT, () => console.log(`DICTATEUR PRONOS démarré sur le port ${PORT} avec PostgreSQL.`));
  } catch (error) {
    console.error('Échec de démarrage / initialisation PostgreSQL :', error.message);
    process.exit(1);
  }
})();

process.on('SIGTERM', async () => { await pool.end(); process.exit(0); });
