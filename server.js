const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const path = require('path');
const { Pool } = require('pg');
const PgSession = require('connect-pg-simple')(session);
const multer = require('multer');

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
let autoEngineState = { enabled: false, running: false, lastRun: null, lastError: null, published: 0, source: 'API-FOOTBALL' };
let autoEngineTimer = null;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '30kb' }));
app.use(express.urlencoded({ extended: false }));

// Endpoint léger pour les contrôles de disponibilité (Render / UptimeRobot).
// Il ne déclenche ni analyse IA ni appel à une API sportive.
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, service: 'DICTATEUR PRONOS', uptimeSeconds: Math.floor(process.uptime()) });
});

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
const couponUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 1 }, fileFilter: (req, file, cb) => { const allowed = ['image/jpeg','image/png','image/webp']; cb(allowed.includes(file.mimetype) ? null : new Error('Format accepté : JPG, PNG ou WEBP.'), allowed.includes(file.mimetype)); } });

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
    CREATE TABLE IF NOT EXISTS announcements (
      id BIGSERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','important','urgent')),
      is_published BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS user_messages (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subject TEXT NOT NULL, body TEXT NOT NULL, read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS premium_until TIMESTAMPTZ;
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS result_status TEXT NOT NULL DEFAULT 'pending';
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS is_montante BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sport TEXT NOT NULL DEFAULT 'football';
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS source_fixture_id TEXT;
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS confidence NUMERIC(5,2);
    CREATE UNIQUE INDEX IF NOT EXISTS tickets_source_fixture_unique ON tickets(source_fixture_id) WHERE source_fixture_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS auto_prediction_reviews (
      id BIGSERIAL PRIMARY KEY, fixture_id TEXT UNIQUE NOT NULL, home TEXT NOT NULL, away TEXT NOT NULL,
      league TEXT NOT NULL, kickoff TIMESTAMPTZ, sport TEXT NOT NULL DEFAULT 'football',
      suggested_prediction TEXT NOT NULL DEFAULT '', confidence NUMERIC(5,2), analysis TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), reviewed_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS ai_coupon_daily_usage (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      usage_day DATE NOT NULL,
      analyses INTEGER NOT NULL DEFAULT 0 CHECK (analyses >= 0),
      PRIMARY KEY (user_id, usage_day)
    );
    CREATE TABLE IF NOT EXISTS ai_coupon_analyses (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      image_name TEXT NOT NULL DEFAULT 'capture',
      result JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ai_coupon_analyses_user_created_idx ON ai_coupon_analyses(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS ai_chat_daily_usage (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      usage_day DATE NOT NULL,
      messages INTEGER NOT NULL DEFAULT 0 CHECK (messages >= 0),
      PRIMARY KEY (user_id, usage_day)
    );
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
    return { id: String(event.id || `${league}-${d}-${home.team?.id}-${away.team?.id}`), sport: fallbackLeague.startsWith('Basketball') ? 'basketball' : (fallbackLeague.startsWith('Tennis') ? 'tennis' : 'football'), league, home: home.team?.displayName || home.team?.name || 'Équipe', away: away.team?.displayName || away.team?.name || 'Équipe', date: d, time, status, dateLabel: d ? new Intl.DateTimeFormat('fr-FR', { timeZone: 'Africa/Douala', day: '2-digit', month: 'short' }).format(new Date(d)) : '', homeScore: home.score ?? null, awayScore: away.score ?? null };
  }).filter(Boolean);
}

app.get('/api/matches/today', async (req, res) => {
  if (Date.now() < fixturesCache.expires) return res.json({ matches: fixturesCache.data, updatedAt: new Date().toISOString(), sources: ['ESPN'], sports: ['football','basketball','tennis'] });
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const date = parts.find(p => p.type === 'year').value + parts.find(p => p.type === 'month').value + parts.find(p => p.type === 'day').value;
    const feeds = [
      { url: `https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${date}`, label: 'Football international' },
      { url: `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${date}`, label: 'Basketball • NBA' },
      { url: `https://site.api.espn.com/apis/site/v2/sports/basketball/wnba/scoreboard?dates=${date}`, label: 'Basketball • WNBA' },
      { url: `https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?dates=${date}`, label: 'Basketball • NCAA' },
      { url: `https://site.api.espn.com/apis/site/v2/sports/tennis/atp/scoreboard?dates=${date}`, label: 'Tennis • ATP' },
      { url: `https://site.api.espn.com/apis/site/v2/sports/tennis/wta/scoreboard?dates=${date}`, label: 'Tennis • WTA' }
    ];
    const responses = await Promise.allSettled(feeds.map(async feed => {
      const response = await fetch(feed.url, { headers: { 'User-Agent': 'DictateurPronos/1.1', 'Accept': 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`${feed.label}: HTTP ${response.status}`);
      return parseEspnEvents(await response.json(), feed.label);
    }));
    let matches = responses.flatMap(r => r.status === 'fulfilled' ? r.value : []);
    if (!matches.some(m => m.sport === 'football')) {
      const fallback = await Promise.allSettled(FOOTBALL_LEAGUES.map(async ([code, label]) => {
        const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${code}/scoreboard?dates=${date}`, { headers: { 'User-Agent': 'DictateurPronos/1.1', 'Accept': 'application/json' }, signal: AbortSignal.timeout(7000) });
        if (!response.ok) throw new Error(`ESPN ${response.status}`);
        return parseEspnEvents(await response.json(), label);
      }));
      matches = matches.concat(fallback.flatMap(r => r.status === 'fulfilled' ? r.value : []));
    }
    const uniqueMatches = new Map();
    for (const match of matches) uniqueMatches.set(`${match.sport || 'football'}-${match.id}`, match);
    matches = [...uniqueMatches.values()].sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));
    fixturesCache = { expires: Date.now() + 5 * 60 * 1000, data: matches };
    res.json({ matches, updatedAt: new Date().toISOString(), sources: ['ESPN'], sports: ['football','basketball','tennis'], unavailableFeeds: feeds.filter((f,i) => responses[i].status === 'rejected').map(f => f.label) });
  } catch (error) {
    console.error('Erreur récupération des calendriers multisports:', error.message);
    res.status(502).json({ error: 'Programme momentanément indisponible.' });
  }
});

// Moteur automatique initial : football via API-FOOTBALL (API-Sports).
// Aucun pronostic n'est inventé si le fournisseur ne renvoie pas de probabilités.
function doualaDate() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}-${parts.find(p => p.type === 'day').value}`;
}
// Limiteur global des appels API-FOOTBALL : espacement minimum pour éviter les HTTP 429.
let apiFootballLastCallAt = 0;
let apiFootballQueue = Promise.resolve();
const API_FOOTBALL_MIN_GAP_MS = 6500;
const apiFootballCache = new Map();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function apiFootball(pathname) {
  const cached = apiFootballCache.get(pathname);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.data);
  const task = async () => {
    const secondCheck = apiFootballCache.get(pathname);
    if (secondCheck && secondCheck.expiresAt > Date.now()) return secondCheck.data;
    const pause = Math.max(0, API_FOOTBALL_MIN_GAP_MS - (Date.now() - apiFootballLastCallAt));
    if (pause) await wait(pause);
    apiFootballLastCallAt = Date.now();
    const response = await fetch(`https://v3.football.api-sports.io${pathname}`, {
      headers: { 'x-apisports-key': process.env.API_FOOTBALL_KEY, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const retryAfter = response.headers.get('retry-after');
      throw new Error(`API-FOOTBALL HTTP ${response.status}${retryAfter ? ` (réessayer après ${retryAfter})` : ''}${detail ? ` : ${detail.slice(0,180)}` : ''}`);
    }
    const data = await response.json();
    if (data.errors && Object.keys(data.errors).length) throw new Error(JSON.stringify(data.errors));
    const result = data.response || [];
    const cacheTtl = /[?&](last|next|team)=/.test(pathname) ? 6 * 60 * 60 * 1000 : 30 * 60 * 1000;
    apiFootballCache.set(pathname, { data: result, expiresAt: Date.now() + cacheTtl });
    return result;
  };
  const pending = apiFootballQueue.then(task, task);
  apiFootballQueue = pending.catch(() => {});
  return pending;
}
function probabilityNumber(value) {
  if (value === null || value === undefined) return null;
  const n = Number(String(value).replace('%', '').replace(',', '.').trim());
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}
function summarizeRecentForm(rows, teamId) {
  const games = (rows || [])
    .filter(x => ['FT','AET','PEN'].includes(x.fixture?.status?.short))
    .sort((a, b) => new Date(b.fixture?.date || 0) - new Date(a.fixture?.date || 0))
    .slice(0, 5);
  let wins = 0, draws = 0, losses = 0, goalsFor = 0, goalsAgainst = 0;
  let cleanSheets = 0, failedToScore = 0, over15 = 0, bothScored = 0, homePlayed = 0, awayPlayed = 0;
  const sequence = [];
  for (const game of games) {
    const isHome = String(game.teams?.home?.id) === String(teamId);
    const own = Number(isHome ? game.goals?.home : game.goals?.away);
    const opp = Number(isHome ? game.goals?.away : game.goals?.home);
    if (!Number.isFinite(own) || !Number.isFinite(opp)) continue;
    goalsFor += own; goalsAgainst += opp;
    if (isHome) homePlayed++; else awayPlayed++;
    if (opp === 0) cleanSheets++;
    if (own === 0) failedToScore++;
    if (own + opp >= 2) over15++;
    if (own > 0 && opp > 0) bothScored++;
    if (own > opp) { wins++; sequence.push('V'); }
    else if (own === opp) { draws++; sequence.push('N'); }
    else { losses++; sequence.push('D'); }
  }
  const n = wins + draws + losses;
  return { played:n, wins, draws, losses, sequence, goalsFor, goalsAgainst,
    avgFor:n ? +(goalsFor/n).toFixed(2) : null, avgAgainst:n ? +(goalsAgainst/n).toFixed(2) : null,
    points:n ? wins*3+draws : 0, cleanSheets, failedToScore, over15, bothScored, homePlayed, awayPlayed };
}
function doualaDateOffset(days) {
  const date = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}-${parts.find(p => p.type === 'day').value}`;
}
function currentFootballSeason() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  const year = Number(parts.find(p => p.type === 'year').value);
  const month = Number(parts.find(p => p.type === 'month').value);
  // La plupart des championnats européens commencent entre juillet et août.
  return month >= 7 ? year : year - 1;
}
async function getRecentTeamForm(teamId) {
  if (!teamId) return null;
  const season = currentFootballSeason();
  const from = doualaDateOffset(-120);
  const to = doualaDateOffset(0);
  // Ne pas utiliser `last`, non autorisé sur certains forfaits gratuits.
  // La période élargie évite de manquer les équipes ayant peu joué récemment.
  let rows = await apiFootball(`/fixtures?team=${encodeURIComponent(teamId)}&season=${season}&from=${from}&to=${to}&timezone=Africa%2FDouala`);
  let form = summarizeRecentForm(rows, teamId);
  // Repli sans filtre de dates si la fenêtre récente ne contient aucun match terminé.
  if (!form.played) {
    rows = await apiFootball(`/fixtures?team=${encodeURIComponent(teamId)}&season=${season}&timezone=Africa%2FDouala`);
    form = summarizeRecentForm(rows, teamId);
  }
  return form;
}
function formText(form) {
  if (!form || !form.played) return 'Forme récente indisponible : aucune rencontre terminée reçue de la source.';
  return `${form.played} derniers matchs (${form.sequence.join('-')}) : ${form.wins} victoire(s), ${form.draws} nul(s), ${form.losses} défaite(s) ; ${form.goalsFor} but(s) marqué(s), ${form.goalsAgainst} encaissé(s), moyenne ${form.avgFor} marqué(s) et ${form.avgAgainst} encaissé(s)/match ; ${form.cleanSheets} clean sheet(s), ${form.failedToScore} match(s) sans marquer, ${form.over15} match(s) à 2 buts ou plus, ${form.bothScored} match(s) où les deux équipes ont marqué ; ${form.points} point(s).`;
}

async function runAutomaticPredictionEngine() {
  if (!process.env.API_FOOTBALL_KEY || process.env.AUTO_PUBLISH_ENABLED === 'false') {
    autoEngineState.enabled = false;
    return { skipped: true, reason: !process.env.API_FOOTBALL_KEY ? 'API_FOOTBALL_KEY manquante' : 'Moteur désactivé' };
  }
  if (autoEngineState.running) return { skipped: true, reason: 'Analyse déjà en cours' };
  autoEngineState.running = true; autoEngineState.enabled = true; autoEngineState.lastError = null;
  let published = 0, queued = 0, analyzed = 0;
  try {
    const fixtures = await apiFootball(`/fixtures?date=${doualaDate()}&timezone=Africa%2FDouala`);
    const upcoming = fixtures.filter(x => x.fixture?.id && x.teams?.home?.name && x.teams?.away?.name && new Date(x.fixture.date) > new Date() && !['FT','AET','PEN','CANC','PST','CANC'].includes(x.fixture.status?.short));
    const pendingIds = await pool.query("SELECT fixture_id FROM auto_prediction_reviews WHERE status IN ('pending','approved','rejected')");
    const known = new Set(pendingIds.rows.map(x => String(x.fixture_id)));
    const existing = await pool.query('SELECT source_fixture_id FROM tickets WHERE source_fixture_id IS NOT NULL');
    for (const row of existing.rows) known.add(String(row.source_fixture_id));
    // Maximum 6 analyses par passage pour rester sous les limites de fréquence du forfait gratuit.
    for (const item of upcoming.filter(x => !known.has(String(x.fixture.id))).slice(0, 4)) {
      analyzed++;
      const fixtureId = String(item.fixture.id);
      let forecast = null, fetchReason = '';
      try {
        const predictions = await apiFootball(`/predictions?fixture=${encodeURIComponent(fixtureId)}`);
        forecast = predictions[0]?.predictions || null;
      } catch (e) { fetchReason = e.message; }
      const percent = forecast?.percent || {};
      const candidates = [
        { label: `Victoire ${item.teams.home.name}`, value: probabilityNumber(percent.home) },
        { label: 'Match nul', value: probabilityNumber(percent.draw) },
        { label: `Victoire ${item.teams.away.name}`, value: probabilityNumber(percent.away) }
      ].filter(x => x.value !== null).sort((a,b) => b.value-a.value);
      const best = candidates[0] || null;
      let homeForm = null, awayForm = null, formNote = 'Forme récente non vérifiée.';
      try {
        [homeForm, awayForm] = await Promise.all([
          getRecentTeamForm(item.teams.home.id), getRecentTeamForm(item.teams.away.id)
        ]);
        formNote = `Forme ${item.teams.home.name} : ${formText(homeForm)} Forme ${item.teams.away.name} : ${formText(awayForm)}`;
      } catch (formError) {
        console.warn(`Forme indisponible pour fixture ${fixtureId}:`, formError.message);
        formNote = 'Les statistiques de forme récente n’ont pas pu être récupérées pour ce match.';
      }
      // La probabilité du fournisseur reste le signal principal; la forme sert de contrôle secondaire.
      let adjusted = best?.value ?? null;
      if (best && homeForm?.played && awayForm?.played) {
        const homeStrength = (homeForm.points / (homeForm.played * 3)) - (awayForm.points / (awayForm.played * 3));
        const homeSelected = best.label === `Victoire ${item.teams.home.name}`;
        const awaySelected = best.label === `Victoire ${item.teams.away.name}`;
        const direction = homeSelected ? homeStrength : awaySelected ? -homeStrength : 0;
        adjusted = Math.max(0, Math.min(100, best.value + direction * 5));
      }
      const confidence = adjusted === null ? null : Number(adjusted.toFixed(1));
      const reason = fetchReason || (!best ? 'Le fournisseur ne donne pas de probabilités exploitables pour ce match.' : confidence < 58 ? `Estimation ajustée à ${confidence.toFixed(1)}%, sous le seuil automatique de 58%.` : 'Sélection admissible après contrôle de la probabilité fournisseur et de la forme récente.');
      const analysis = `Analyse croisée • Source probabilités : API-FOOTBALL • ${best ? `Probabilité fournisseur : ${best.value.toFixed(1)}%. Estimation après contrôle secondaire de la forme : ${confidence.toFixed(1)}%. Conseil fournisseur : ${forecast?.advice || best.label}.` : 'Aucune probabilité exploitable reçue.'} ${formNote} La forme est un indicateur historique, pas une garantie. Les cotes ne sont pas utilisées comme seule base de décision.`;
      if (best && confidence >= 58) {
        const premium = confidence >= 70;
        const inserted = await pool.query(`INSERT INTO tickets(home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status,result_status,sport,source_fixture_id,confidence)
          VALUES($1,$2,$3,$4,$5,$6,$7,FALSE,'published','pending','football',$8,$9)
          ON CONFLICT (source_fixture_id) WHERE source_fixture_id IS NOT NULL DO NOTHING RETURNING id`,
          [item.teams.home.name,item.teams.away.name,item.league?.name||'Football',item.fixture.date,`${best.label} (${confidence.toFixed(1)}%)`,analysis,premium,fixtureId,confidence]);
        if (inserted.rowCount) published++;
      } else {
        await pool.query(`INSERT INTO auto_prediction_reviews(fixture_id,home,away,league,kickoff,sport,suggested_prediction,confidence,analysis,reason,status)
          VALUES($1,$2,$3,$4,$5,'football',$6,$7,$8,$9,'pending') ON CONFLICT(fixture_id) DO NOTHING`,
          [fixtureId,item.teams.home.name,item.teams.away.name,item.league?.name||'Football',item.fixture.date,best?.label||'',confidence,analysis,reason]);
        queued++;
      }
    }
    autoEngineState.lastRun = new Date().toISOString(); autoEngineState.published = published;
    autoEngineState.queued = queued; autoEngineState.analyzed = analyzed;
    return { ok:true, analyzed, published, queued, totalUpcoming:upcoming.length };
  } catch (error) {
    autoEngineState.lastError=error.message; console.error('Moteur de pronostics automatique :',error.message);
    return {ok:false,error:error.message,published,queued};
  } finally { autoEngineState.running=false; }
}
app.get('/api/admin/auto-engine', admin, async (req,res) => {
  try {
    const counts=await pool.query("SELECT COUNT(*) FILTER(WHERE status='pending')::int AS pending, COUNT(*) FILTER(WHERE status='approved')::int AS approved, COUNT(*) FILTER(WHERE status='rejected')::int AS rejected FROM auto_prediction_reviews");
    res.json({...autoEngineState,enabled:!!process.env.API_FOOTBALL_KEY&&process.env.AUTO_PUBLISH_ENABLED!=='false',keyConfigured:!!process.env.API_FOOTBALL_KEY,sports:['football'],intervalHours:6,maxAnalysesPerRun:4,review:counts.rows[0]});
  } catch(e){res.status(500).json({error:'Impossible de charger le statut du moteur.'});}
});
app.get('/api/admin/auto-engine/review', admin, async (req,res)=>{
  try{const r=await pool.query("SELECT * FROM auto_prediction_reviews WHERE status='pending' ORDER BY created_at DESC LIMIT 100");res.json({reviews:r.rows});}
  catch(e){console.error(e);res.status(500).json({error:'Impossible de charger les pronostics à valider.'});}
});
app.post('/api/admin/auto-engine/review/:id/approve', admin, async (req,res)=>{
  const client=await pool.connect();
  try{
    const id=Number(req.params.id), prediction=String(req.body.prediction||'').trim().slice(0,300);
    if(!prediction)return res.status(400).json({error:'Saisissez ou confirmez un pronostic avant de publier.'});
    await client.query('BEGIN');
    const found=await client.query("SELECT * FROM auto_prediction_reviews WHERE id=$1 AND status='pending' FOR UPDATE",[id]);
    if(!found.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Ce pronostic est déjà traité ou introuvable.'});}
    const v=found.rows[0];
    await client.query(`INSERT INTO tickets(home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status,result_status,sport,source_fixture_id,confidence)
      VALUES($1,$2,$3,$4,$5,$6,$7,FALSE,'published','pending',$8,$9,$10)
      ON CONFLICT (source_fixture_id) WHERE source_fixture_id IS NOT NULL DO NOTHING`,
      [v.home,v.away,v.league,v.kickoff,prediction,`${v.analysis} • Publication validée manuellement par l’administrateur.`,Number(v.confidence||0)>=70,v.sport,v.fixture_id,v.confidence]);
    await client.query("UPDATE auto_prediction_reviews SET status='approved',reviewed_at=NOW() WHERE id=$1",[id]);
    await client.query('COMMIT');res.json({ok:true});
  }catch(e){await client.query('ROLLBACK');console.error(e);res.status(500).json({error:'Impossible de publier ce pronostic.'});}
  finally{client.release();}
});
app.post('/api/admin/auto-engine/review/:id/reject', admin, async (req,res)=>{
  try{const r=await pool.query("UPDATE auto_prediction_reviews SET status='rejected',reviewed_at=NOW() WHERE id=$1 AND status='pending'",[Number(req.params.id)]);if(!r.rowCount)return res.status(404).json({error:'Pronostic introuvable ou déjà traité.'});res.json({ok:true});}
  catch(e){console.error(e);res.status(500).json({error:'Impossible de refuser ce pronostic.'});}
});
app.post('/api/admin/auto-engine/run', admin, (req,res)=>{if(autoEngineState.running)return res.status(409).json({error:'Une analyse est déjà en cours.'});res.json({ok:true,started:true,message:'Analyse démarrée. Vous pouvez suivre sa progression dans le tableau de bord.'});setImmediate(()=>runAutomaticPredictionEngine().catch(err=>console.error('Lancement manuel du moteur:',err.message)));});

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
async function generateGemini(contents, generationConfig = {}) {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({ contents, generationConfig: { temperature: 0.2, maxOutputTokens: 2200, ...generationConfig } }),
    signal: AbortSignal.timeout(90000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload.error?.message || `Service IA HTTP ${response.status}`;
    throw Object.assign(new Error(message), { status: response.status === 429 ? 429 : 502, provider: true });
  }
  const raw = payload.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('').trim();
  if (!raw) throw Object.assign(new Error('Le service IA n’a pas retourné de réponse exploitable.'), { status: 502, provider: true });
  return raw;
}
function normalizeTeamName(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\b(fc|cf|sc|ac|as|afc|club|football|de|the)\b/g, ' ').replace(/[^a-z0-9]/g, '');
}
async function enrichCouponFootballSelections(selections) {
  if (!process.env.API_FOOTBALL_KEY) return { note: 'API sportive non configurée : aucune statistique de forme en direct n’a été vérifiée.', matches: [] };
  const football = (selections || []).filter(s => String(s.sport || '').toLowerCase().includes('foot') || String(s.match || '').includes('—') || String(s.match || '').includes(' vs ')).slice(0, 2);
  if (!football.length) return { note: 'Aucune sélection de football clairement identifiable. Les données sportives en direct ne sont pas disponibles pour les autres sports dans cette version.', matches: [] };
  try {
    const upcoming = await apiFootball('/fixtures?next=50&timezone=Africa%2FDouala');
    const enriched = [];
    for (const selection of football) {
      const title = normalizeTeamName(selection.match);
      const found = upcoming.find(f => {
        const home = normalizeTeamName(f.teams?.home?.name), away = normalizeTeamName(f.teams?.away?.name);
        return home && away && title.includes(home) && title.includes(away);
      });
      if (!found) { enriched.push({ match: selection.match, status: 'non_identifié', detail: 'Match non retrouvé dans les prochaines rencontres API-FOOTBALL; aucune statistique actuelle ne peut être confirmée.' }); continue; }
      try {
        const [homeForm, awayForm] = await Promise.all([getRecentTeamForm(found.teams.home.id), getRecentTeamForm(found.teams.away.id)]);
        enriched.push({ match: `${found.teams.home.name} — ${found.teams.away.name}`, league: found.league?.name, kickoff: found.fixture?.date, home: formText(homeForm), away: formText(awayForm), status: 'statistiques_vérifiées' });
      } catch (e) { enriched.push({ match: selection.match, status: 'statistiques_indisponibles', detail: e.message }); }
    }
    return { note: 'Données réelles API-FOOTBALL pour au plus deux rencontres identifiées. Aucun H2H, blessure ou marché spécialisé n’est supposé si non fourni.', matches: enriched };
  } catch (e) {
    return { note: `Récupération des statistiques impossible : ${e.message}. Ne pas présenter les statistiques comme vérifiées.`, matches: [] };
  }
}

// Assistant conversationnel réservé aux membres : réponses fondées sur les données disponibles dans le site.
app.post('/api/assistant/chat', user, async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Assistant momentanément indisponible. Contactez l’administration.' });
  const message = String(req.body.message || '').trim().slice(0, 2000);
  if (!message) return res.status(400).json({ error: 'Écrivez votre question.' });
  let chatUsageDay = null, chatReserved = false;
  try {
    const day = await pool.query("SELECT (NOW() AT TIME ZONE 'Africa/Douala')::date AS d");
    chatUsageDay = day.rows[0].d;
    const reserved = await pool.query(`INSERT INTO ai_chat_daily_usage(user_id,usage_day,messages) VALUES($1,$2,1)
      ON CONFLICT(user_id,usage_day) DO UPDATE SET messages=ai_chat_daily_usage.messages+1
      WHERE ai_chat_daily_usage.messages < 20 RETURNING messages`, [req.session.user.id, day.rows[0].d]);
    if (!reserved.rowCount) return res.status(429).json({ error: 'Vous avez atteint la limite de 20 messages de l’assistant pour aujourd’hui. Revenez demain.' });
    chatReserved = true;
    const [tickets, reviews] = await Promise.all([
      pool.query("SELECT home,away,league,kickoff,prediction,analysis,confidence,result_status FROM tickets WHERE status='published' ORDER BY id DESC LIMIT 15"),
      pool.query("SELECT home,away,league,kickoff,suggested_prediction,confidence,reason FROM auto_prediction_reviews WHERE status='pending' ORDER BY id DESC LIMIT 5")
    ]);
    const context = { pronostics_publies: tickets.rows, propositions_en_attente_non_publiques: reviews.rows };
    const history = Array.isArray(req.body.history) ? req.body.history.slice(-8).map(item => ({ role: item.role === 'model' ? 'model' : 'user', parts: [{ text: String(item.text || '').slice(0, 1200) }] })).filter(item => item.parts[0].text) : [];
    const systemPrompt = `Tu es l'assistant sportif de DICTATEUR PRONOS. Réponds en français, clairement et sans exagération. Utilise uniquement le contexte de l'application ci-dessous pour les faits concernant ses pronostics. Si une donnée manque, dis-le explicitement et ne l'invente pas. Ne prétends pas consulter des statistiques en direct si elles ne figurent pas dans le contexte. N'expose jamais les noms de fournisseurs techniques. N'encourage pas à miser davantage; rappelle qu'aucun pari n'est sûr. CONTEXTE APPLICATION : ${JSON.stringify(context)}`;
    const contents = [{ role: 'user', parts: [{ text: systemPrompt }] }, ...history, { role: 'user', parts: [{ text: message }] }];
    const raw = await generateGemini(contents, { maxOutputTokens: 900 });
    res.json({ ok: true, answer: raw, remaining: Math.max(0, 20 - Number(reserved.rows[0].messages)) });
  } catch (error) {
    if (chatReserved && chatUsageDay) await pool.query('UPDATE ai_chat_daily_usage SET messages=GREATEST(0,messages-1) WHERE user_id=$1 AND usage_day=$2', [req.session.user.id, chatUsageDay]).catch(e => console.error('Assistant quota rollback:', e));
    console.error('Assistant utilisateur:', error.message);
    res.status(error.status || 502).json({ error: error.status === 429 ? 'L’assistant est temporairement très sollicité. Réessayez dans un instant.' : 'Impossible de répondre pour le moment. Réessayez plus tard.' });
  }
});

// Analyseur IA de coupons : 3 analyses réussies par utilisateur et par jour (heure de Douala).
app.get('/api/ai-coupon/usage', user, async (req, res) => {
  try {
    const r = await pool.query("SELECT COALESCE((SELECT analyses FROM ai_coupon_daily_usage WHERE user_id=$1 AND usage_day=(NOW() AT TIME ZONE 'Africa/Douala')::date),0)::int AS used", [req.session.user.id]);
    res.json({ used: r.rows[0].used, limit: 3, remaining: Math.max(0, 3-r.rows[0].used) });
  } catch (error) { console.error('AI usage:', error); res.status(500).json({ error: 'Impossible de vérifier le quota IA.' }); }
});

app.get('/api/ai-coupon/history', user, async (req, res) => {
  try {
    const r = await pool.query('SELECT id, result, created_at FROM ai_coupon_analyses WHERE user_id=$1 ORDER BY id DESC LIMIT 10', [req.session.user.id]);
    res.json({ analyses: r.rows });
  } catch (error) { console.error('AI history:', error); res.status(500).json({ error: 'Impossible de charger votre historique IA.' }); }
});

app.post('/api/ai-coupon/analyze', user, (req, res, next) => {
  couponUpload.single('screenshot')(req, res, error => {
    if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.message || 'Capture invalide.' });
    next();
  });
}, async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Le service IA n’est pas configuré. Contactez l’administration.' });
  if (!req.file) return res.status(400).json({ error: 'Ajoutez une capture d’écran de votre coupon.' });
  const mime = req.file.mimetype;
  if (!['image/jpeg','image/png','image/webp'].includes(mime)) return res.status(400).json({ error: 'Format accepté : JPG, PNG ou WEBP.' });

  // Réservation atomique du quota : deux requêtes simultanées ne peuvent pas dépasser 3.
  const day = await pool.query("SELECT (NOW() AT TIME ZONE 'Africa/Douala')::date AS d");
  const usageDay = day.rows[0].d;
  const reserve = await pool.query(`INSERT INTO ai_coupon_daily_usage(user_id,usage_day,analyses) VALUES($1,$2,1)
    ON CONFLICT(user_id,usage_day) DO UPDATE SET analyses=ai_coupon_daily_usage.analyses+1
    WHERE ai_coupon_daily_usage.analyses < 3 RETURNING analyses`, [req.session.user.id, usageDay]);
  if (!reserve.rowCount) return res.status(429).json({ error: 'Vous avez utilisé vos 3 analyses gratuites aujourd’hui. Revenez demain.' });

  try {
    const extractionPrompt = `Lis cette capture de coupon. Extrais chaque sélection sans inventer. Réponds uniquement en JSON strict avec les clés titre, selections, cote_totale. Chaque sélection doit contenir sport (football|basketball|tennis|autre|indéterminé), match, marche, choix, cote, date (ou vide). Si illisible, écris "illisible". N'évalue pas encore les statistiques. Ne transforme pas une cote en probabilité réelle.`;
    const extractionRaw = await generateGemini([{ role: 'user', parts: [{ text: extractionPrompt }, { inline_data: { mime_type: mime, data: req.file.buffer.toString('base64') } }] }], { responseMimeType: 'application/json', maxOutputTokens: 1600 });
    let extracted;
    try { extracted = JSON.parse(extractionRaw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
    catch { throw Object.assign(new Error('La capture n’a pas pu être lue correctement. Essayez une image plus nette.'), { status: 502, provider: true }); }
    const sportsContext = await enrichCouponFootballSelections(extracted.selections || []);
    const analysisPrompt = `Tu es un analyste sportif prudent. Analyse ce coupon en profondeur, mais ne fabrique aucune donnée. Données extraites de la capture : ${JSON.stringify(extracted)}. Données statistiques vérifiées : ${JSON.stringify(sportsContext)}.\nPour chaque sélection, évalue le marché réel, la cohérence du choix, les risques liés au type de pari, la cote et sa probabilité implicite (1/cote si cote numérique), puis compare uniquement aux statistiques réellement fournies. Les statistiques de forme portent sur les 5 derniers matchs; elles ne prouvent pas le résultat futur. Pour basketball/tennis, marchés corners/cartons, blessures, confrontations directes ou classement non documentés, indique explicitement "données non vérifiées". Si le match n'a pas été identifié, ne donne aucune statistique spécifique. Ne prétends jamais avoir consulté des données absentes. Évalue les sélections indépendamment puis le risque global du combiné, l'effet du nombre de sélections et les éventuelles corrélations évidentes. N'affirme pas qu'une sélection est sûre.\nRéponds en JSON strict avec clés: titre (string), selections (array d'objets {sport,match,marche,choix,cote,risque,justification,statistiques,probabilite_implicite}), cote_totale (string), niveau_global (faible|modere|eleve|indetermine), points_faibles (array), analyse (string), alternative_prudente (string), limites (string), sources (array de strings). Risque: faible|moyen|élevé|indéterminé. L'alternative doit être une piste hypothétique, jamais une garantie. Sources doivent mentionner uniquement les données effectivement utilisées. Réponds en français.`;
    const finalRaw = await generateGemini([{ role: 'user', parts: [{ text: analysisPrompt }] }], { responseMimeType: 'application/json', maxOutputTokens: 2400 });
    let result;
    try { result = JSON.parse(finalRaw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
    catch { throw Object.assign(new Error('La réponse de l’analyse est illisible. Réessayez avec une capture plus nette.'), { status: 502, provider: true }); }
    result.limites = [result.limites || '', sportsContext.note].filter(Boolean).join(' ');
    await pool.query('INSERT INTO ai_coupon_analyses(user_id,image_name,result) VALUES($1,$2,$3::jsonb)', [req.session.user.id, (req.file.originalname || 'capture').slice(0,180), JSON.stringify(result)]);
    const used = reserve.rows[0].analyses;
    res.json({ ok: true, result, used, remaining: Math.max(0,3-used) });
  } catch (error) {
    // En cas d'échec du fournisseur, restituer l'analyse réservée.
    await pool.query('UPDATE ai_coupon_daily_usage SET analyses=GREATEST(0,analyses-1) WHERE user_id=$1 AND usage_day=$2', [req.session.user.id, usageDay]).catch(e => console.error('Quota rollback:', e));
    console.error('Analyse coupon IA:', error.message);
    res.status(error.status || 502).json({ error: error.status === 429 ? 'Le service d’analyse est momentanément limité. Réessayez plus tard ; votre analyse n’a pas été comptée.' : 'L’analyse a échoué. Réessayez plus tard avec une capture plus nette. Votre quota n’a pas été consommé.' });
  }
});

app.post('/api/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '') || (password || '').length < 8) return res.status(400).json({ error: 'Nom, e-mail valide et mot de passe de 8 caractères minimum requis.' });
  try {
    const cleanName = name.trim();
    const cleanEmail = email.trim().toLowerCase();
    const result = await pool.query('INSERT INTO users(name,email,password,credits) VALUES($1,$2,$3,3) RETURNING id,name,email,is_admin', [cleanName, cleanEmail, bcrypt.hashSync(password, 12)]);
    const u = result.rows[0];
    req.session.user = { id: Number(u.id), name: u.name, email: u.email, is_admin: u.is_admin };
    req.session.save(err => err ? res.status(500).json({ error: 'Impossible d’ouvrir la session. Réessayez.' }) : res.json({ ok: true, user: req.session.user }));
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Cette adresse e-mail est déjà utilisée.' });
    console.error('Erreur inscription:', error);
    res.status(500).json({ error: 'Erreur lors de la création du compte.' });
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

app.get('/api/announcements', async (req, res) => {
  try { const r = await pool.query("SELECT id,title,body,priority,created_at FROM announcements WHERE is_published=TRUE ORDER BY id DESC LIMIT 10"); res.json({ announcements: r.rows }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger les communiqués.' }); }
});
app.get('/api/messages', user, async (req, res) => {
  try { const r = await pool.query('SELECT id,subject,body,read_at,created_at FROM user_messages WHERE user_id=$1 ORDER BY id DESC LIMIT 100', [req.session.user.id]); res.json({ messages: r.rows }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger vos messages.' }); }
});
app.post('/api/messages/:id/read', user, async (req, res) => {
  try { await pool.query('UPDATE user_messages SET read_at=NOW() WHERE id=$1 AND user_id=$2', [Number(req.params.id), req.session.user.id]); res.json({ ok: true }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de mettre à jour le message.' }); }
});

app.get('/api/history', async (req, res) => {
  try {
    const r = await pool.query("SELECT id,home,away,league,kickoff,is_premium,is_montante,result_status,status FROM tickets WHERE status='archived' OR result_status IN ('won','lost') ORDER BY id DESC LIMIT 300");
    res.json({ tickets: r.rows });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger l’historique.' }); }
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
    const [users, pending, tickets, payments, results, archived] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM users WHERE is_admin=FALSE'),
      pool.query("SELECT COUNT(*)::int AS n FROM payments WHERE status='pending'"),
      pool.query("SELECT COUNT(*)::int AS n FROM tickets WHERE status='published'"),
      pool.query('SELECT * FROM payments ORDER BY id DESC LIMIT 30'),
      pool.query("SELECT COUNT(*) FILTER (WHERE result_status='pending')::int AS pending, COUNT(*) FILTER (WHERE result_status='won')::int AS won, COUNT(*) FILTER (WHERE result_status='lost')::int AS lost FROM tickets WHERE status='published'"),
      pool.query("SELECT COUNT(*)::int AS n FROM tickets WHERE status='archived'")
    ]);
    res.json({ users: users.rows[0].n, pending: pending.rows[0].n, tickets: tickets.rows[0].n, payments: payments.rows, results: results.rows[0], archived: archived.rows[0].n });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger le tableau de bord.' }); }
});

app.get('/api/admin/communications', admin, async (req, res) => {
  try {
    const [announcements, messages, unread, totalUsers, revenue, newUsers] = await Promise.all([
      pool.query('SELECT id,title,body,priority,is_published,created_at FROM announcements ORDER BY id DESC LIMIT 50'),
      pool.query('SELECT m.id,m.subject,m.body,m.created_at,u.name AS user_name,u.email AS user_email FROM user_messages m JOIN users u ON u.id=m.user_id ORDER BY m.id DESC LIMIT 50'),
      pool.query('SELECT COUNT(*)::int AS n FROM user_messages WHERE read_at IS NULL'),
      pool.query('SELECT COUNT(*)::int AS n FROM users WHERE is_admin=FALSE'),
      pool.query("SELECT COALESCE(SUM(amount),0)::int AS n FROM payments WHERE status='approved'"),
      pool.query("SELECT COUNT(*)::int AS n FROM users WHERE is_admin=FALSE AND created_at >= NOW()-INTERVAL '7 days'")
    ]);
    res.json({ announcements:announcements.rows, messages:messages.rows, unread:unread.rows[0].n, totalUsers:totalUsers.rows[0].n, revenue:revenue.rows[0].n, newUsers7d:newUsers.rows[0].n });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger le centre de communication.' }); }
});
app.post('/api/admin/announcements', admin, async (req, res) => {
  try {
    const title=String(req.body.title||'').trim().slice(0,120), body=String(req.body.body||'').trim().slice(0,5000), priority=req.body.priority;
    if (!title || !body || !['normal','important','urgent'].includes(priority)) return res.status(400).json({ error:'Titre, contenu et priorité valides obligatoires.' });
    const r=await pool.query('INSERT INTO announcements(title,body,priority) VALUES($1,$2,$3) RETURNING id',[title,body,priority]);
    res.json({ok:true,id:Number(r.rows[0].id)});
  } catch(error){console.error(error);res.status(500).json({error:'Impossible de publier le communiqué.'});}
});
app.delete('/api/admin/announcements/:id', admin, async (req,res)=>{
  try{await pool.query('DELETE FROM announcements WHERE id=$1',[Number(req.params.id)]);res.json({ok:true});}
  catch(error){console.error(error);res.status(500).json({error:'Impossible de supprimer le communiqué.'});}
});
app.post('/api/admin/messages', admin, async (req,res)=>{
  try{
    const email=String(req.body.email||'').trim().toLowerCase(), subject=String(req.body.subject||'').trim().slice(0,120), body=String(req.body.body||'').trim().slice(0,5000);
    if(!subject||!body)return res.status(400).json({error:'Objet et message obligatoires.'});
    let result;
    if(email){result=await pool.query('SELECT id FROM users WHERE email=$1 AND is_admin=FALSE',[email]);if(!result.rowCount)return res.status(404).json({error:'Aucun membre trouvé avec cet e-mail.'});await pool.query('INSERT INTO user_messages(user_id,subject,body) VALUES($1,$2,$3)',[result.rows[0].id,subject,body]);res.json({ok:true,sent:1});}
    else{result=await pool.query('INSERT INTO user_messages(user_id,subject,body) SELECT id,$1,$2 FROM users WHERE is_admin=FALSE RETURNING id',[subject,body]);res.json({ok:true,sent:result.rowCount});}
  }catch(error){console.error(error);res.status(500).json({error:'Impossible d’envoyer le message.'});}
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
app.get('/api/admin/ticket-history', admin, async (req, res) => {
  try { const r = await pool.query("SELECT id,home,away,league,kickoff,is_premium,is_montante,result_status,status FROM tickets WHERE status='archived' ORDER BY id DESC LIMIT 300"); res.json({ tickets: r.rows }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger les tickets archivés.' }); }
});
app.post('/api/admin/tickets/:id/archive', admin, async (req, res) => {
  try { const r = await pool.query("UPDATE tickets SET status='archived' WHERE id=$1 AND status='published'", [Number(req.params.id)]);
    if (!r.rowCount) return res.status(404).json({ error: 'Ticket introuvable ou déjà archivé.' });
    res.json({ ok: true });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible d’archiver ce ticket.' }); }
});
app.post('/api/admin/tickets/:id/restore', admin, async (req, res) => {
  try { const r = await pool.query("UPDATE tickets SET status='published' WHERE id=$1 AND status='archived'", [Number(req.params.id)]);
    if (!r.rowCount) return res.status(404).json({ error: 'Ticket archivé introuvable.' });
    res.json({ ok: true });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de restaurer ce ticket.' }); }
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
    if (process.env.API_FOOTBALL_KEY && process.env.AUTO_PUBLISH_ENABLED !== 'false') {
      setTimeout(() => runAutomaticPredictionEngine().catch(err => console.error(err)), 15000);
      autoEngineTimer = setInterval(() => runAutomaticPredictionEngine().catch(err => console.error(err)), 6 * 60 * 60 * 1000);
      autoEngineTimer.unref?.();
    }
    app.listen(PORT, () => console.log(`DICTATEUR PRONOS démarré sur le port ${PORT} avec PostgreSQL.`));
  } catch (error) {
    console.error('Échec de démarrage / initialisation PostgreSQL :', error.message);
    process.exit(1);
  }
})();

process.on('SIGTERM', async () => { await pool.end(); process.exit(0); });
