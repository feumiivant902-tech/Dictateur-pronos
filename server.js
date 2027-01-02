const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const path = require('path');
const { Pool } = require('pg');
const PgSession = require('connect-pg-simple')(session);
const multer = require('multer');
const crypto = require('crypto');

if (!process.env.DATABASE_URL) {
  console.error('ERREUR : la variable DATABASE_URL manque. Ajoutez la chaîne Prisma Postgres dans Render > Environment.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'disable' ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 20000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000
});

// PostgreSQL peut fermer une connexion inactive ou la réinitialiser pendant
// un cycle Render. Les lectures isolées du moteur sont réessayées une fois ;
// aucune transaction d'écriture n'est rejouée automatiquement.
pool.on('error', error => {
  console.error('[PostgreSQL][Pool] Connexion inactive perdue :', error.message);
});
async function queryWithTransientRetry(db, sql, params = [], label = 'requête') {
  try {
    return await db.query(sql, params);
  } catch (error) {
    const message = String(error?.message || '');
    const transient = /Connection terminated unexpectedly|ECONNRESET|socket hang up|Connection terminated|timeout expired/i.test(message);
    if (!transient) throw error;
    console.warn(`[PostgreSQL] ${label} interrompue ; nouvelle tentative unique dans 700 ms : ${message}`);
    await new Promise(resolve => setTimeout(resolve, 700));
    return db.query(sql, params);
  }
}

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

// Fonctions communes de date : toutes les journées sont calculées en heure du Cameroun.
function doualaDateFor(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}-${parts.find(p => p.type === 'day').value}`;
}
function doualaDate() { return doualaDateFor(new Date()); }
function normalizeKickoffDate(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  // Les champs datetime-local sont saisis en heure du Cameroun (UTC+1).
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? `${value}:00+01:00` : value;
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function isValidTodayFixture(value, now = Date.now()) {
  const normalized = normalizeKickoffDate(value);
  const kickoffTime = normalized ? new Date(normalized).getTime() : NaN;
  return Number.isFinite(kickoffTime) && doualaDateFor(normalized) === doualaDate() && kickoffTime > now;
}
const AUTO_DAILY_LIMIT = 5;
const AUTO_SCAN_LIMIT = 10;
let autoEngineState = { enabled: false, running: false, lastRun: null, lastError: null, published: 0, queued: 0, analyzed: 0, dailyUsed: 0, dailyRemaining: AUTO_DAILY_LIMIT, source: 'multi-sources' };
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
    ALTER TABLE unlocks ADD COLUMN IF NOT EXISTS access_type TEXT NOT NULL DEFAULT 'legacy';
    ALTER TABLE unlocks ADD COLUMN IF NOT EXISTS credits_spent INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS manual_combinations (
      id BIGSERIAL PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      total_odds NUMERIC(10,3) NOT NULL,
      access_type TEXT NOT NULL DEFAULT 'free' CHECK (access_type IN ('free','vip','paid')),
      price_credits INTEGER NOT NULL DEFAULT 1 CHECK (price_credits >= 1),
      result_status TEXT NOT NULL DEFAULT 'pending' CHECK (result_status IN ('pending','won','lost')),
      selections JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE manual_combinations ADD COLUMN IF NOT EXISTS selections JSONB NOT NULL DEFAULT '[]'::jsonb;
    CREATE TABLE IF NOT EXISTS manual_combination_unlocks (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      combination_id BIGINT NOT NULL REFERENCES manual_combinations(id) ON DELETE CASCADE,
      credits_spent INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, combination_id)
    );
    CREATE INDEX IF NOT EXISTS manual_combination_unlocks_created_idx
      ON manual_combination_unlocks(created_at DESC);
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
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS markets JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE auto_prediction_reviews ADD COLUMN IF NOT EXISTS markets JSONB NOT NULL DEFAULT '[]'::jsonb;
    CREATE UNIQUE INDEX IF NOT EXISTS tickets_source_fixture_unique ON tickets(source_fixture_id) WHERE source_fixture_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS auto_prediction_reviews (
      id BIGSERIAL PRIMARY KEY, fixture_id TEXT UNIQUE NOT NULL, home TEXT NOT NULL, away TEXT NOT NULL,
      league TEXT NOT NULL, kickoff TIMESTAMPTZ, sport TEXT NOT NULL DEFAULT 'football',
      suggested_prediction TEXT NOT NULL DEFAULT '', confidence NUMERIC(5,2), analysis TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      markets JSONB NOT NULL DEFAULT '[]'::jsonb,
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
    CREATE TABLE IF NOT EXISTS odds_api_monthly_budget (
      month_key TEXT PRIMARY KEY,
      credits_reserved INTEGER NOT NULL DEFAULT 0 CHECK (credits_reserved >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    -- Mémoire d'apprentissage : données ajoutées sans toucher aux comptes/tickets existants.
    CREATE TABLE IF NOT EXISTS learning_predictions (
      id BIGSERIAL PRIMARY KEY,
      ticket_id BIGINT UNIQUE NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      fixture_id TEXT,
      home TEXT NOT NULL,
      away TEXT NOT NULL,
      league TEXT NOT NULL,
      market TEXT NOT NULL,
      confidence NUMERIC(5,2),
      odds NUMERIC(8,3),
      outcome TEXT NOT NULL CHECK(outcome IN ('won','lost')),
      home_goals INTEGER NOT NULL,
      away_goals INTEGER NOT NULL,
      learned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS team_learning_profiles (
      team_key TEXT NOT NULL,
      team_name TEXT NOT NULL,
      league TEXT NOT NULL,
      played INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      draws INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      goals_for INTEGER NOT NULL DEFAULT 0,
      goals_against INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(team_key, league)
    );
    CREATE TABLE IF NOT EXISTS market_learning_stats (
      league TEXT NOT NULL,
      market TEXT NOT NULL,
      predictions INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      confidence_sum NUMERIC(12,2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(league, market)
    );
    CREATE TABLE IF NOT EXISTS auto_engine_scans (
      fixture_id TEXT NOT NULL,
      scan_date DATE NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'scanned',
      scanned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(fixture_id, scan_date)
    );
    CREATE TABLE IF NOT EXISTS tennis_match_history (
      event_id TEXT PRIMARY KEY,
      tour TEXT NOT NULL CHECK (tour IN ('ATP','WTA')),
      match_date TIMESTAMPTZ NOT NULL,
      player_a TEXT NOT NULL,
      player_b TEXT NOT NULL,
      winner TEXT NOT NULL,
      score TEXT NOT NULL DEFAULT '',
      surface TEXT NOT NULL DEFAULT 'unknown',
      raw_data JSONB NOT NULL DEFAULT '{}'::jsonb,
      imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS tennis_history_date_idx ON tennis_match_history(tour,match_date DESC);
    CREATE TABLE IF NOT EXISTS tennis_player_profiles (
      tour TEXT NOT NULL CHECK (tour IN ('ATP','WTA')),
      player_name TEXT NOT NULL,
      matches_120 INTEGER NOT NULL DEFAULT 0,
      wins_120 INTEGER NOT NULL DEFAULT 0,
      losses_120 INTEGER NOT NULL DEFAULT 0,
      last10 JSONB NOT NULL DEFAULT '[]'::jsonb,
      surface_stats JSONB NOT NULL DEFAULT '{}'::jsonb,
      elo NUMERIC(8,2) NOT NULL DEFAULT 1500,
      surface_elo JSONB NOT NULL DEFAULT '{}'::jsonb,
      last_match TIMESTAMPTZ,
      matches_last7 INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(tour,player_name)
    );
    CREATE INDEX IF NOT EXISTS tennis_player_profiles_updated_idx ON tennis_player_profiles(updated_at DESC);
    CREATE TABLE IF NOT EXISTS tennis_external_player_checks (
      player_name TEXT PRIMARY KEY,
      verified_tour TEXT,
      external_player_id BIGINT,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      response_status TEXT NOT NULL DEFAULT 'unknown'
    );
    CREATE INDEX IF NOT EXISTS tennis_external_player_checks_date_idx ON tennis_external_player_checks(checked_at DESC);
    CREATE TABLE IF NOT EXISTS tennis_external_player_check_failures (
      id BIGSERIAL PRIMARY KEY,
      player_name TEXT NOT NULL,
      error_message TEXT NOT NULL DEFAULT 'Erreur inconnue',
      attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS tennis_external_player_check_failures_date_idx ON tennis_external_player_check_failures(attempted_at DESC);
    CREATE TABLE IF NOT EXISTS tennis_engine_runs (
      id BIGSERIAL PRIMARY KEY,
      run_date DATE NOT NULL DEFAULT CURRENT_DATE,
      source TEXT NOT NULL DEFAULT 'ESPN',
      history_imported INTEGER NOT NULL DEFAULT 0,
      upcoming_count INTEGER NOT NULL DEFAULT 0,
      candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
      diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS montante_automation (
      id INTEGER PRIMARY KEY CHECK(id=1), enabled BOOLEAN NOT NULL DEFAULT FALSE,
      starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ, last_publish_date DATE,
      last_run_at TIMESTAMPTZ, last_message TEXT NOT NULL DEFAULT 'Automatisation inactive',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO montante_automation(id) VALUES(1) ON CONFLICT(id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS montante_automation_runs (
      id BIGSERIAL PRIMARY KEY, run_date DATE NOT NULL, outcome TEXT NOT NULL,
      ticket_id BIGINT REFERENCES tickets(id) ON DELETE SET NULL,
      total_odds NUMERIC(8,2), combined_probability NUMERIC(6,2), details JSONB NOT NULL DEFAULT '[]'::jsonb,
      message TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(run_date)
    );
    -- Registre extensible des sources externes de CONSENSUS INTELLIGENCE.
    CREATE TABLE IF NOT EXISTS consensus_sources (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, source_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'prepared', enabled BOOLEAN NOT NULL DEFAULT FALSE,
      last_checked_at TIMESTAMPTZ, last_status TEXT, last_message TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS consensus_source_checks (
      id BIGSERIAL PRIMARY KEY, source_id TEXT NOT NULL REFERENCES consensus_sources(id) ON DELETE CASCADE,
      ok BOOLEAN NOT NULL, http_status INTEGER, response_count INTEGER,
      message TEXT NOT NULL DEFAULT '', checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO consensus_sources(id,name,source_type,status,enabled)
      VALUES('footystats','FootyStats','statistics','prepared',FALSE)
      ON CONFLICT(id) DO NOTHING;
    INSERT INTO consensus_sources(id,name,source_type,status,enabled)
      VALUES('sportmonks','Sportmonks','fixtures_statistics','prepared',FALSE)
      ON CONFLICT(id) DO NOTHING;
    INSERT INTO consensus_sources(id,name,source_type,status,enabled)
      VALUES('openfootball','OpenFootball (CC0)','historical_results','prepared',TRUE)
      ON CONFLICT(id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS consensus_footystats_leagues (
      league_id TEXT NOT NULL, season_id TEXT NOT NULL, league_name TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '', season_name TEXT NOT NULL DEFAULT '',
      raw_data JSONB NOT NULL DEFAULT '{}'::jsonb, imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(league_id,season_id)
    );
    CREATE TABLE IF NOT EXISTS consensus_footystats_teams (
      season_id TEXT NOT NULL, team_id TEXT NOT NULL, team_name TEXT NOT NULL DEFAULT '',
      raw_data JSONB NOT NULL, imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(season_id,team_id)
    );
    CREATE TABLE IF NOT EXISTS consensus_footystats_matches (
      season_id TEXT NOT NULL, match_id TEXT NOT NULL, match_date TIMESTAMPTZ,
      home_name TEXT NOT NULL DEFAULT '', away_name TEXT NOT NULL DEFAULT '',
      match_status TEXT NOT NULL DEFAULT '', raw_data JSONB NOT NULL,
      imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(season_id,match_id)
    );
    CREATE INDEX IF NOT EXISTS consensus_footystats_matches_date_idx ON consensus_footystats_matches(match_date);
    CREATE TABLE IF NOT EXISTS consensus_openfootball_matches (
      match_id TEXT PRIMARY KEY, season_id TEXT NOT NULL, league_code TEXT NOT NULL,
      league_name TEXT NOT NULL DEFAULT '', match_date TIMESTAMPTZ NOT NULL,
      home_name TEXT NOT NULL, away_name TEXT NOT NULL,
      home_goals INTEGER NOT NULL, away_goals INTEGER NOT NULL,
      raw_data JSONB NOT NULL DEFAULT '{}'::jsonb,
      imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS consensus_openfootball_team_date_idx
      ON consensus_openfootball_matches(match_date DESC);
    CREATE INDEX IF NOT EXISTS consensus_checks_source_date_idx ON consensus_source_checks(source_id,checked_at DESC);
    CREATE INDEX IF NOT EXISTS auto_engine_scans_date_idx ON auto_engine_scans(scan_date, scanned_at DESC);
    CREATE INDEX IF NOT EXISTS learning_predictions_league_idx ON learning_predictions(league, learned_at DESC);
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


// -----------------------------------------------------------------------------
// TENNIS INTELLIGENCE ENGINE — première version prudente, sans frais d'API.
// ESPN fournit les calendriers et scores. Le modèle Elo est calculé uniquement
// à partir des résultats effectivement reçus ; aucune statistique n'est inventée.
// Publication protégée : seuils statistiques, cotes The Odds API et contrôle Gemini obligatoires.
// -----------------------------------------------------------------------------
const tennisEngineState = { running: false, lastRun: null, lastError: null, historyImported: 0, upcoming: 0, candidates: 0, publicationEnabled: false };
let tennisHistoryFetchCache = { expiresAt: 0, events: [], diagnostics: null, failedTours: [], requests: [] };
function tennisAutoPublishReady() { return process.env.AUTO_PUBLISH_ENABLED !== 'false' && !!(process.env.LIVE_TENNIS_API_KEY && process.env.THE_ODDS_API_KEY && process.env.GEMINI_API_KEY); }
function tennisCompactDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone:'Africa/Douala', year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(d);
  return parts.find(x=>x.type==='year').value + parts.find(x=>x.type==='month').value + parts.find(x=>x.type==='day').value;
}
function tennisCompetitors(match) {
  const rows = match?.competitors || [];
  if (rows.length < 2) return null;
  const names = rows.slice(0,2).map(x => x.athlete?.displayName || x.athlete?.fullName || x.team?.displayName || x.team?.name || x.displayName || x.name || '');
  if (!names[0] || !names[1]) return null;
  return { rows: rows.slice(0,2), names };
}
function tennisEventSurface(event, match) {
  const venue = match?.venue || event?.venue || {};
  const tournament = event?.tournament || event?.league || {};
  const raw = [
    match?.surface, event?.surface, venue?.surface, venue?.court?.surface,
    match?.court?.surface, event?.court?.surface, tournament?.surface,
    match?.venue?.name, event?.venue?.name,
    ...(match?.notes||[]).map(x=>x?.headline), ...(event?.notes||[]).map(x=>x?.headline)
  ].filter(Boolean).join(' ').toLowerCase();
  if (/clay|terre battue/.test(raw)) return 'clay';
  if (/grass|gazon/.test(raw)) return 'grass';
  if (/hard|dur|plexicushion|laykold|acrylic/.test(raw)) return 'hard';
  return 'unknown';
}
function parseTennisEvents(payload, tour) {
  const parsed = [];
  const events = Array.isArray(payload?.events) ? payload.events : [];
  let groupingCount = 0, competitionCount = 0;
  for (const event of events) {
    // ESPN tennis renvoie des tournois ; les matchs sont imbriqués dans groupings[].competitions[].
    const matches = [];
    if (Array.isArray(event?.competitions)) matches.push(...event.competitions);
    for (const grouping of (event?.groupings || [])) {
      groupingCount++;
      if (Array.isArray(grouping?.competitions)) matches.push(...grouping.competitions);
    }
    // Compatibilité avec certaines réponses qui exposent directement un match.
    if (!matches.length && Array.isArray(event?.competitors)) matches.push(event);
    for (const match of matches) {
      competitionCount++;
      const info = tennisCompetitors(match); if (!info) continue;
      const date = match.date || event.date || null;
      if (!date || !Number.isFinite(new Date(date).getTime())) continue;
      const status = match.status?.type || event.status?.type || {};
      const statusText = `${status.name || ''} ${status.description || ''} ${status.detail || ''}`.toLowerCase();
      const completed = status.completed === true || /final|completed|retired|walkover/.test(statusText);
      const winnerIndex = info.rows.findIndex(x => x.winner === true);
      const lines = info.rows.map(x => Array.isArray(x.linescores) ? x.linescores.map(y => y.value ?? y.displayValue ?? '').join('-') : String(x.score ?? ''));
      const league = event.name || event.league?.name || event.season?.name || `${tour} Tennis`;
      const matchId = match.id || match.uid || `${date}-${info.names.join('-')}`;
      parsed.push({
        id: `${tour}:${event.id || league}:${matchId}`, tour,
        date: new Date(date).toISOString(), playerA: info.names[0], playerB: info.names[1],
        status: String(statusText || (completed ? 'completed' : 'scheduled')).trim(),
        completed, winner: winnerIndex >= 0 ? info.names[winnerIndex] : null,
        score: lines.join(' / '), surface: tennisEventSurface(event, match), league
      });
    }
  }
  const statusCounts = {};
  for (const m of parsed) statusCounts[m.status || 'unknown'] = (statusCounts[m.status || 'unknown'] || 0) + 1;
  return { matches: parsed, stats: {
    tournaments:events.length, groupings:groupingCount, competitions:competitionCount, parsed:parsed.length,
    completed:parsed.filter(m=>m.completed).length,
    winnerIdentified:parsed.filter(m=>!!m.winner).length,
    completedWithWinner:parsed.filter(m=>m.completed && !!m.winner).length,
    statusSamples:Object.entries(statusCounts).slice(0,12).map(([status,count])=>({status,count}))
  } };
}
const LIVE_TENNIS_API_BASE = 'https://api.livetennisapi.com/api/public/v1';
function tennisNameKey(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
}
async function fetchLiveTennisApi(path) {
  const key = process.env.LIVE_TENNIS_API_KEY;
  if (!key) throw new Error('LIVE_TENNIS_API_KEY non configurée');
  const response = await fetch(`${LIVE_TENNIS_API_BASE}${path}`, {
    headers:{Accept:'application/json','X-API-Key':key,'User-Agent':'DICTATEUR-PRONOS/1.0'},
    signal:AbortSignal.timeout(18000)
  });
  const body = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(`Live Tennis API HTTP ${response.status}: ${body.error || response.statusText}`);
  return body;
}
async function fetchLiveTennisFixtures(tour) {
  const body = await fetchLiveTennisApi(`/fixtures?tour=${tour.toLowerCase()}&draw=singles&limit=200`);
  const rows = Array.isArray(body.data) ? body.data : [];
  const statusCounts = {};
  for (const row of rows) {
    const status = String(row?.status || 'unknown').toLowerCase();
    statusCounts[status] = (statusCounts[status] || 0) + 1;
  }
  const matches = rows.filter(x => x && String(x.tour||'').toLowerCase()===tour.toLowerCase() &&
      String(x.status||'')==='scheduled' && x.player1_name && x.player2_name && x.start_time).map(x => ({
        id:String(x.id), tour:tour.toUpperCase(), date:new Date(x.start_time).toISOString(),
        playerA:x.player1_name, playerB:x.player2_name, surface:tennisEventSurface(x,{}),
        league:x.tournament || `${tour.toUpperCase()} Tennis`, status:'scheduled', completed:false,
        source:'Live Tennis API', externalId:x.id
      })).filter(x=>Number.isFinite(new Date(x.date).getTime()));
  return {matches, diagnostics:{received:rows.length,scheduledSingles:matches.length,statusCounts,
    earliestFixture:matches.length ? matches.map(x=>x.date).sort()[0] : null,
    latestFixture:matches.length ? matches.map(x=>x.date).sort().slice(-1)[0] : null}};
}
async function verifyTennisPlayerCircuit(profileRows) {
  if (!process.env.LIVE_TENNIS_API_KEY) return {checked:0,mismatches:[],status:'not_configured',sampleSize:profileRows.length,queried:0,deferred:profileRows.length,errors:0,verifiedPlayerKeys:[]};
  // Vérification progressive de tous les joueurs rencontrés dans l'historique.
  // Le plafond journalier laisse une marge sous le quota gratuit de 100 appels/jour
  // (les deux appels fixtures et les éventuels autres usages restent possibles).
  const cachedRows = await pool.query(`SELECT player_name,verified_tour,response_status FROM tennis_external_player_checks WHERE checked_at>NOW()-INTERVAL '30 days'`);
  const cache = new Map(cachedRows.rows.map(x=>[tennisNameKey(x.player_name),x]));
  const dailyUsage = await pool.query(`
    SELECT
      ((SELECT COUNT(*) FROM tennis_external_player_checks WHERE checked_at>=date_trunc('day',NOW())) +
       (SELECT COUNT(*) FROM tennis_external_player_check_failures WHERE attempted_at>=date_trunc('day',NOW())))::int AS recorded_used,
      COALESCE((SELECT (diagnostics->'circuitVerification'->>'dailyUsedBefore')::int +
                       (diagnostics->'circuitVerification'->>'queried')::int
                FROM tennis_engine_runs
                WHERE created_at>=date_trunc('day',NOW())
                  AND diagnostics->'circuitVerification' ? 'queried'
                ORDER BY created_at DESC LIMIT 1),0)::int AS last_run_used`);
  const dailyLimit = 85;
  // Le dernier diagnostic permet aussi de compter les échecs des anciennes versions,
  // qui n'étaient pas enregistrés en base et auraient sinon fait dépasser le quota.
  const usedToday = Math.max(Number(dailyUsage.rows[0]?.recorded_used||0),Number(dailyUsage.rows[0]?.last_run_used||0));
  const remaining = Math.max(0,dailyLimit-usedToday);
  // Ne pas retenter immédiatement les joueurs ayant échoué récemment : un 429
  // est une consigne de ralentissement, pas une raison de relancer 80 requêtes.
  const recentFailures = await pool.query(`SELECT DISTINCT player_name FROM tennis_external_player_check_failures
    WHERE attempted_at>NOW()-INTERVAL '24 hours'`);
  const failedRecently = new Set(recentFailures.rows.map(x=>tennisNameKey(x.player_name)));
  const pendingCandidates = profileRows
    .filter(p=>!cache.has(tennisNameKey(p.player_name)) && !failedRecently.has(tennisNameKey(p.player_name)))
    .sort((a,b)=>(b.matches_120-a.matches_120)||(b.elo-a.elo));
  // Limite volontairement basse : les deux appels fixtures et les appels joueurs
  // partagent le quota du même compte. Le quota restant sera utilisé progressivement.
  const safeDailyBatch = Math.min(20, remaining);
  const pending = pendingCandidates.slice(0,safeDailyBatch);
  let cursor=0, errors=0, rateLimited=false;
  const errorSamples=[];
  async function worker() {
    while (cursor < pending.length && !rateLimited) {
      const profile = pending[cursor++];
      try {
        const body = await fetchLiveTennisApi(`/players?search=${encodeURIComponent(profile.player_name)}&limit=10`);
        const players = Array.isArray(body.data) ? body.data : [];
        const target = tennisNameKey(profile.player_name);
        const exact = players.find(x=>tennisNameKey(x.name)===target && ['atp','wta'].includes(String(x.tour||'').toLowerCase()));
        const verifiedTour = exact ? String(exact.tour).toUpperCase() : null;
        const responseStatus = exact ? 'verified' : 'not_exact_or_unclassified';
        const row = {player_name:profile.player_name,verified_tour:verifiedTour,response_status:responseStatus};
        cache.set(target,row);
        await pool.query(`INSERT INTO tennis_external_player_checks(player_name,verified_tour,external_player_id,checked_at,response_status)
          VALUES($1,$2,$3,NOW(),$4) ON CONFLICT(player_name) DO UPDATE SET verified_tour=EXCLUDED.verified_tour,external_player_id=EXCLUDED.external_player_id,checked_at=NOW(),response_status=EXCLUDED.response_status`,
          [profile.player_name,verifiedTour,exact?.id || null,responseStatus]);
      } catch(e) {
        errors++;
        const message=String(e?.message||e).slice(0,300);
        if (/HTTP 429|rate_limited|abuse_throttled/i.test(message)) rateLimited=true;
        errorSamples.push({player:profile.player_name,error:message});
        await pool.query(`INSERT INTO tennis_external_player_check_failures(player_name,error_message,attempted_at) VALUES($1,$2,NOW())`,[profile.player_name,message]).catch(dbError=>console.error('[Tennis] Impossible d’enregistrer un échec de vérification:',dbError.message));
        console.warn(`[Tennis] Vérification Live Tennis API échouée pour ${profile.player_name}: ${message}`);
      }
    }
  }
  // Un seul worker : évite les rafales parallèles qui déclenchent les 429.
  await worker();
  const mismatches=[], verifiedPlayerKeys=[]; let checked=0;
  for (const profile of profileRows) {
    const row=cache.get(tennisNameKey(profile.player_name));
    if (row?.response_status==='verified' && row.verified_tour) {
      checked++;
      verifiedPlayerKeys.push(`${row.verified_tour}:${tennisNameKey(profile.player_name)}`);
      if(row.verified_tour!==profile.tour) mismatches.push({player:profile.player_name,espnTour:profile.tour,verifiedTour:row.verified_tour});
    }
  }
  const verifiedTours = {};
  for (const [nameKey,row] of cache.entries()) {
    if (row?.response_status==='verified' && ['ATP','WTA'].includes(String(row.verified_tour||'').toUpperCase())) {
      verifiedTours[nameKey] = String(row.verified_tour).toUpperCase();
    }
  }
  return {checked,mismatches,status:rateLimited?'rate_limited':'completed',sampleSize:profileRows.length,queried:cursor,deferred:Math.max(0,pendingCandidates.length-cursor),skippedRecentFailures:failedRecently.size,errors,errorSamples:errorSamples.slice(0,20),cacheDays:30,dailyLimit,safeDailyBatch,dailyUsedBefore:usedToday,dailyUsedAfter:Math.min(dailyLimit,usedToday+cursor),verifiedPlayerKeys,verifiedTours};
}
// Données agrégées ouvertes sous CC BY 4.0 : références globales, jamais des stats individuelles.
let openTennisStudiesCache = { data:null, expiresAt:0, error:null };
async function fetchOpenTennisStudies() {
  if (openTennisStudiesCache.data && openTennisStudiesCache.expiresAt > Date.now()) {
    return { data:openTennisStudiesCache.data, status:'cached', error:null };
  }
  try {
    const response = await fetch('https://blog.livetennisapi.com/studies.json', {
      headers:{Accept:'application/json','User-Agent':'DICTATEUR-PRONOS/1.0'},
      signal:AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error(`Open Tennis Data HTTP ${response.status}`);
    const data = await response.json();
    if (!String(data?.licence||'').startsWith('CC BY 4.0') || !String(data?.attribution||'').includes('Live Tennis API') || !Array.isArray(data?.studies)) {
      throw new Error('Format ou licence Open Tennis Data non reconnu');
    }
    const hold = data.studies.find(x=>x.id==='hold-rate');
    const comeback = data.studies.find(x=>x.id==='first-set-comeback');
    const tiebreaks = data.studies.find(x=>x.id==='tiebreaks');
    if (!hold || !Array.isArray(hold.by_surface) || !Array.isArray(hold.by_tour)) {
      throw new Error('Statistiques de service absentes du jeu de données');
    }
    const clean = {
      asOf:String(data.as_of||''), attribution:'Live Tennis API', licence:'CC BY 4.0',
      methodNote:String(data.method_note||''),
      holdRate:{bySurface:hold.by_surface,byTour:hold.by_tour,serviceGames:Number(hold.service_games)||0},
      comeback:comeback?{overallPct:Number(comeback.overall_comeback_pct),bySurface:comeback.by_surface||[],byTour:comeback.by_tour||[]}:null,
      tiebreaks:tiebreaks?{bySurface:tiebreaks.by_surface||[]}:null
    };
    openTennisStudiesCache={data:clean,expiresAt:Date.now()+12*60*60*1000,error:null};
    return {data:clean,status:'loaded',error:null};
  } catch (error) {
    openTennisStudiesCache.error=String(error?.message||error).slice(0,200);
    return {data:openTennisStudiesCache.data,status:openTennisStudiesCache.data?'stale_cache':'unavailable',error:openTennisStudiesCache.error};
  }
}
function getOpenTennisBenchmark(studies,tour,surface) {
  if (!studies) return null;
  const normalizedTour=String(tour||'').toUpperCase();
  const normalizedSurface=String(surface||'').toLowerCase();
  const tourLabel=normalizedTour==='ATP'?'ATP':normalizedTour==='WTA'?'WTA':null;
  const surfaceHold=studies.holdRate?.bySurface?.find(x=>String(x.surface).toLowerCase()===normalizedSurface);
  const tourHold=studies.holdRate?.byTour?.find(x=>String(x.tour).toUpperCase()===tourLabel);
  const surfaceTie=studies.tiebreaks?.bySurface?.find(x=>String(x.surface).toLowerCase()===normalizedSurface);
  const surfaceComeback=studies.comeback?.bySurface?.find(x=>String(x.surface).toLowerCase()===normalizedSurface);
  const tourComeback=studies.comeback?.byTour?.find(x=>String(x.tour).toUpperCase()===tourLabel);
  return {
    source:'Live Tennis API — Open Tennis Data',asOf:studies.asOf,licence:studies.licence,
    scope:'Références agrégées du circuit, pas des statistiques individuelles des joueurs.',
    serviceHoldSurfacePct:surfaceHold?Number(surfaceHold.hold_pct):null,
    serviceHoldTourPct:tourHold?Number(tourHold.hold_pct):null,
    tiebreakSetPct:surfaceTie?Number(surfaceTie.sets_to_tiebreak_pct):null,
    comebackSurfacePct:surfaceComeback?Number(surfaceComeback.comeback_pct):null,
    comebackTourPct:tourComeback?Number(tourComeback.comeback_pct):null
  };
}
async function fetchTennisScoreboard(tour, dateKey) {
  // Pour ESPN Tennis, une date YYYYMMDD ou un mois YYYYMM est plus fiable
  // qu'une plage de dates, qui peut omettre les tournois chevauchant la plage.
  const url = `https://site.api.espn.com/apis/site/v2/sports/tennis/${tour.toLowerCase()}/scoreboard?dates=${encodeURIComponent(dateKey)}&limit=500`;
  const response = await fetch(url, { headers:{Accept:'application/json','User-Agent':'DICTATEUR-PRONOS/1.0'}, signal:AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error(`ESPN ${tour} ${dateKey} HTTP ${response.status}`);
  const payload = await response.json();
  const result = parseTennisEvents(payload, tour.toUpperCase());
  return { ...result, tour:tour.toUpperCase(), dateKey, httpStatus:response.status };
}

const tennisOddsCache = new Map();
async function getTennisOddsForUpcoming(fixtures) {
  const output = new Map();
  const diagnostics = { configured:!!process.env.THE_ODDS_API_KEY, sportsMatched:0, requests:0, events:0, matchedFixtures:0, errors:[] };
  if (!process.env.THE_ODDS_API_KEY || !fixtures.length) return { odds:output, diagnostics };
  let sports;
  try { sports = await getOddsApiSports(); }
  catch (e) { diagnostics.errors.push(`Catalogue The Odds API: ${String(e.message||e).slice(0,160)}`); return { odds:output, diagnostics }; }
  const tennisSports = (sports||[]).filter(x=>x && x.active && String(x.key||'').startsWith('tennis_'));
  const assigned = new Map();
  for (const fixture of fixtures) {
    const league = tennisNameKey(fixture.league);
    if (!league) continue;
    // Correspondance stricte avec le nom du tournoi du catalogue officiel.
    const sport = tennisSports.find(x => {
      const title = tennisNameKey(x.title || x.details || '');
      return title && (title === league || league.includes(title) || title.includes(league));
    });
    if (sport) assigned.set(sport.key, sport);
  }
  diagnostics.sportsMatched = assigned.size;
  for (const [sportKey] of [...assigned.entries()].slice(0,2)) {
    let cached = tennisOddsCache.get(sportKey);
    if (!cached || cached.expiresAt <= Date.now()) {
      try {
        const qs = new URLSearchParams({ regions:THE_ODDS_API_REGION, markets:'h2h', oddsFormat:'decimal', dateFormat:'iso' });
        const data = await oddsApiRequest(`/sports/${encodeURIComponent(sportKey)}/odds?${qs}`, { reserveCredits:1 });
        cached = { data:Array.isArray(data)?data:[], expiresAt:Date.now()+6*60*60*1000 };
        tennisOddsCache.set(sportKey,cached);
        diagnostics.requests++;
      } catch (e) {
        diagnostics.errors.push(`${sportKey}: ${String(e.message||e).slice(0,160)}`);
        continue;
      }
    }
    diagnostics.events += cached.data.length;
    const group = fixtures.filter(f => {
      const league = tennisNameKey(f.league);
      const sport = tennisSports.find(x=>x.key===sportKey);
      const title = tennisNameKey(sport?.title || sport?.details || '');
      return title && (title===league || league.includes(title) || title.includes(league));
    });
    for (const fixture of group) {
      const a = tennisNameKey(fixture.playerA), b = tennisNameKey(fixture.playerB);
      const kickoff = new Date(fixture.date).getTime();
      const event = cached.data.find(e => {
        const h = tennisNameKey(e.home_team), aw = tennisNameKey(e.away_team);
        return ((h===a && aw===b)||(h===b && aw===a)) &&
          Math.abs(new Date(e.commence_time).getTime()-kickoff) <= 6*60*60*1000;
      });
      if (!event || !Array.isArray(event.bookmakers)) continue;
      const bookProbabilities = [];
      const selectedOdds = [];
      for (const book of event.bookmakers) {
        const market = (book.markets||[]).find(x=>x.key==='h2h');
        if (!market) continue;
        const marketUpdated=Date.parse(market.last_update||book.last_update||'');
        if (!Number.isFinite(marketUpdated) || Date.now()-marketUpdated>6*60*60*1000 || marketUpdated>Date.now()+5*60*1000) continue;
        const oa = (market.outcomes||[]).find(x=>tennisNameKey(x.name)===a);
        const ob = (market.outcomes||[]).find(x=>tennisNameKey(x.name)===b);
        const pa = 1/Number(oa?.price), pb = 1/Number(ob?.price);
        if (!oa || !ob || !Number.isFinite(pa) || !Number.isFinite(pb) || pa<=0 || pb<=0) continue;
        const fairA = pa/(pa+pb);
        bookProbabilities.push({ fairA, bookmaker:book.title||book.key||'Bookmaker' });
        selectedOdds.push({ a:Number(oa.price), b:Number(ob.price), bookmaker:book.title||book.key||'Bookmaker' });
      }
      if (bookProbabilities.length < 2) continue;
      const meanA = bookProbabilities.reduce((n,x)=>n+x.fairA,0)/bookProbabilities.length;
      const meanB = 1-meanA;
      output.set(`${fixture.tour}:${fixture.id}`, {
        playerAProbability:Number((meanA*100).toFixed(2)),
        playerBProbability:Number((meanB*100).toFixed(2)),
        bookmakers:bookProbabilities.length,
        bestOddsA:Number(Math.max(...selectedOdds.map(x=>x.a)).toFixed(2)),
        bestOddsB:Number(Math.max(...selectedOdds.map(x=>x.b)).toFixed(2)),
        bestBookmakerA:selectedOdds.reduce((best,x)=>x.a>best.a?x:best,selectedOdds[0]).bookmaker,
        bestBookmakerB:selectedOdds.reduce((best,x)=>x.b>best.b?x:best,selectedOdds[0]).bookmaker,
        source:'The Odds API', eventId:String(event.id||'')
      });
      diagnostics.matchedFixtures++;
    }
  }
  return { odds:output, diagnostics };
}
async function getTennisDailyUsage(db=pool) {
  const today=doualaDate();
  const r=await db.query(`SELECT COUNT(*)::int AS used FROM tickets
    WHERE sport='tennis' AND source_fixture_id IS NOT NULL
    AND (created_at AT TIME ZONE 'Africa/Douala')::date=$1::date`,[today]);
  const used=Number(r.rows[0]?.used||0);
  return {used,remaining:Math.max(0,5-used)};
}

async function runTennisIntelligenceAnalysis() {
  if (tennisEngineState.running) return { ok:false, message:'Une analyse tennis est déjà en cours.' };
  tennisEngineState.running = true; tennisEngineState.lastError = null;
  try {
    const now = new Date();
    const openTennisStudiesResult = await fetchOpenTennisStudies();
    const openTennisStudies = openTennisStudiesResult.data;
    const from = new Date(now.getTime() - 120*24*60*60*1000);
    const monthKeys = [];
    const monthCursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
    while (monthCursor <= now) {
      monthKeys.push(`${monthCursor.getUTCFullYear()}${String(monthCursor.getUTCMonth()+1).padStart(2,'0')}`);
      monthCursor.setUTCMonth(monthCursor.getUTCMonth()+1);
    }
    let historyEvents, historyFilterDiagnostics, failedTours, historyRequestDiagnostics, historyCacheRefreshed=false;
    if (tennisHistoryFetchCache.expiresAt > Date.now()) {
      historyEvents=tennisHistoryFetchCache.events;
      historyFilterDiagnostics=tennisHistoryFetchCache.diagnostics;
      failedTours=tennisHistoryFetchCache.failedTours;
      historyRequestDiagnostics=tennisHistoryFetchCache.requests;
    } else {
      historyCacheRefreshed=true;
      const historyRequests = await Promise.allSettled(['atp','wta'].flatMap(t=>monthKeys.map(month=>fetchTennisScoreboard(t,month))));
      const historyResults = historyRequests.flatMap(x=>x.status==='fulfilled'?[x.value]:[]);
      const parsedHistoryMatches = historyResults.flatMap(x=>x.matches);
      const completedWithWinnerBeforeWindow = parsedHistoryMatches.filter(x=>x.completed && x.winner && x.playerA && x.playerB && (x.winner===x.playerA || x.winner===x.playerB));
      historyEvents = completedWithWinnerBeforeWindow.filter(x=>new Date(x.date)>=from && new Date(x.date)<=now);
      historyFilterDiagnostics = {
        parsedMatches:parsedHistoryMatches.length,
        completedMatches:parsedHistoryMatches.filter(x=>x.completed).length,
        identifiedWinners:parsedHistoryMatches.filter(x=>!!x.winner).length,
        completedWithWinner:completedWithWinnerBeforeWindow.length,
        inside120Days:historyEvents.length,
        oldestParsedDate:parsedHistoryMatches.length ? parsedHistoryMatches.map(x=>x.date).sort()[0] : null,
        newestParsedDate:parsedHistoryMatches.length ? parsedHistoryMatches.map(x=>x.date).sort().slice(-1)[0] : null
      };
      failedTours = historyRequests.map((x,i)=>x.status==='rejected'?`${['ATP','WTA'][Math.floor(i/monthKeys.length)]} ${monthKeys[i%monthKeys.length]}: ${x.reason.message}`:null).filter(Boolean);
      historyRequestDiagnostics=historyResults.map(x=>({tour:x.tour,dateKey:x.dateKey,...x.stats}));
      tennisHistoryFetchCache={expiresAt:Date.now()+6*60*60*1000,events:historyEvents,diagnostics:historyFilterDiagnostics,failedTours,requests:historyRequestDiagnostics};
    }
    let imported = 0;
    if (historyCacheRefreshed) for (const m of historyEvents) {
      const result = await pool.query(`INSERT INTO tennis_match_history(event_id,tour,match_date,player_a,player_b,winner,score,surface,raw_data)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
        ON CONFLICT(event_id) DO UPDATE SET match_date=EXCLUDED.match_date,player_a=EXCLUDED.player_a,player_b=EXCLUDED.player_b,winner=EXCLUDED.winner,score=EXCLUDED.score,surface=EXCLUDED.surface,raw_data=EXCLUDED.raw_data`,
        [m.id,m.tour,m.date,m.playerA,m.playerB,m.winner,m.score,m.surface,JSON.stringify(m)]);
      imported += result.rowCount ? 1 : 0;
    }
    const todayStart = new Date(`${doualaDate()}T00:00:00+01:00`);
    const todayEnd = new Date(todayStart.getTime()+24*60*60*1000-1);
    const todayKey = tennisCompactDate(todayStart);
    const upcomingSettled = await Promise.allSettled(['atp','wta'].map(t=>fetchTennisScoreboard(t,todayKey)));
    const espnUpcoming = upcomingSettled.flatMap(x=>x.status==='fulfilled'?x.value.matches:[])
      .filter(x=>!x.completed && new Date(x.date)>now && doualaDateFor(x.date)===doualaDate());
    const liveApiFixtures=[];
    const liveApiFixtureErrors=[];
    const liveFixtureDiagnostics=[];
    // ESPN fournit le calendrier du jour ; Live Tennis API sert à vérifier les identités
    // ATP/WTA. Cela préserve le quota quotidien de vérification des joueurs.
    // STRICT RULE: seuls les matchs du jour Africa/Douala et pas encore commencés sont admis.
    const chosenUpcoming = espnUpcoming;
    const todayDouala = doualaDate();
    const upcoming = chosenUpcoming
      .filter(x=>!x.completed && Number.isFinite(new Date(x.date).getTime()) && new Date(x.date)>now && doualaDateFor(x.date)===todayDouala)
      .sort((a,b)=>new Date(a.date)-new Date(b.date));
    const allHistory = await pool.query(`SELECT tour,match_date,player_a,player_b,winner,surface FROM tennis_match_history
      WHERE match_date >= NOW()-INTERVAL '120 days' ORDER BY match_date ASC`);
    // Circuit normalization: use only Live Tennis identities already verified/cached.
    // If both players are verified but belong to different tours, exclude that row from
    // profile/Elo calculations. If at least one is verified, anchor the match to that tour.
    const profileSeedRows = [];
    const seedNames = new Map();
    for (const row of allHistory.rows) {
      for (const name of [row.player_a,row.player_b]) {
        const k = tennisNameKey(name);
        if (k && !seedNames.has(k)) seedNames.set(k,{tour:row.tour,player_name:name,matches_120:0,elo:1500});
      }
    }
    const circuitVerification = await verifyTennisPlayerCircuit([...seedNames.values()]);
    const verifiedTours = circuitVerification.verifiedTours || {};
    const normalizedHistoryRows = [];
    let circuitAnchoredRows = 0, circuitConflictRowsExcluded = 0, circuitUnverifiedRows = 0;
    for (const row of allHistory.rows) {
      const tourA = verifiedTours[tennisNameKey(row.player_a)] || null;
      const tourB = verifiedTours[tennisNameKey(row.player_b)] || null;
      if (tourA && tourB && tourA !== tourB) {
        circuitConflictRowsExcluded++;
        continue;
      }
      const correctedTour = tourA || tourB || String(row.tour||'').toUpperCase();
      if (tourA || tourB) circuitAnchoredRows++;
      else circuitUnverifiedRows++;
      normalizedHistoryRows.push({...row,tour:correctedTour});
    }
    const allHistoryRowsForEngine = normalizedHistoryRows;
    const ratings = new Map(), surfaceRatings = new Map(), records = new Map(), headToHead = new Map();
    const keyOf=(tour,name)=>`${tour}:${String(name).trim().toLowerCase()}`;
    const ratingOf=(map,k)=>map.has(k)?map.get(k):1500;
    const surfaceKey=(tour,name,surface)=>`${keyOf(tour,name)}:${surface}`;
    const surfaceKnown=s=>['hard','clay','grass'].includes(String(s||'').toLowerCase());
    for (const m of allHistoryRowsForEngine) {
      const a=keyOf(m.tour,m.player_a), b=keyOf(m.tour,m.player_b), w=keyOf(m.tour,m.winner);
      const aWon=w===a, bWon=w===b;
      const ra=ratingOf(ratings,a), rb=ratingOf(ratings,b), expectedA=1/(1+Math.pow(10,(rb-ra)/400));
      const scoreA=aWon?1:0, delta=32*(scoreA-expectedA);
      ratings.set(a,ra+delta); ratings.set(b,rb-delta);
      const surface=String(m.surface||'unknown').toLowerCase();
      if (surfaceKnown(surface)) {
        const sa=surfaceKey(m.tour,m.player_a,surface), sb=surfaceKey(m.tour,m.player_b,surface);
        const sra=ratingOf(surfaceRatings,sa), srb=ratingOf(surfaceRatings,sb);
        const sexpectedA=1/(1+Math.pow(10,(srb-sra)/400));
        const sdelta=24*((aWon?1:0)-sexpectedA);
        surfaceRatings.set(sa,sra+sdelta); surfaceRatings.set(sb,srb-sdelta);
      }
      const date=new Date(m.match_date);
      for (const [k,opponent,won,displayName] of [[a,m.player_b,aWon,m.player_a],[b,m.player_a,bWon,m.player_b]]) {
        const rec=records.get(k)||{tour:m.tour,name:displayName,played:0,wins:0,losses:0,lastMatch:null,matches:[],surfaces:{},matchesLast7:0};
        rec.played++; if(won) rec.wins++; else rec.losses++;
        rec.lastMatch=date;
        rec.matches.push({date:date.toISOString(),result:won?'W':'L',opponent,surface});
        if(surfaceKnown(surface)) { const st=rec.surfaces[surface]||{played:0,wins:0,losses:0}; st.played++; if(won)st.wins++;else st.losses++; rec.surfaces[surface]=st; }
        if (date.getTime()>=now.getTime()-7*24*60*60*1000) rec.matchesLast7++;
        records.set(k,rec);
      }
      const pair=[a,b].sort().join('|');
      const h2h=headToHead.get(pair)||{matches:0,aWins:0,bWins:0};
      h2h.matches++; const firstIsA=pair.split('|')[0]===a; if(aWon) { if(firstIsA)h2h.aWins++;else h2h.bWins++; } else if(bWon) { if(firstIsA)h2h.bWins++;else h2h.aWins++; }
      headToHead.set(pair,h2h);
    }
    const profileRows=[];
    for (const [k,rec] of records) {
      const [tour]=k.split(':');
      const last10=rec.matches.slice(-10).map(x=>x.result);
      const surfaceElo={};
      for (const surface of ['hard','clay','grass']) surfaceElo[surface]=Math.round(ratingOf(surfaceRatings,surfaceKey(tour,rec.name,surface)));
      profileRows.push({tour,player_name:rec.name,matches_120:rec.played,wins_120:rec.wins,losses_120:rec.losses,last10,surface_stats:rec.surfaces,elo:Number(ratingOf(ratings,k).toFixed(2)),surface_elo:surfaceElo,last_match:rec.lastMatch?.toISOString()||null,matches_last7:rec.matchesLast7});
    }
    const verifiedPlayerKeys = new Set(circuitVerification.verifiedPlayerKeys);
    const {verifiedPlayerKeys: _internalVerifiedKeys, verifiedTours: _internalVerifiedTours, ...circuitVerificationDiagnostics} = circuitVerification;
    const verifiedProfileRows = profileRows.filter(x=>verifiedPlayerKeys.has(`${x.tour}:${tennisNameKey(x.player_name)}`));
    if(verifiedProfileRows.length) {
      await pool.query(`INSERT INTO tennis_player_profiles(tour,player_name,matches_120,wins_120,losses_120,last10,surface_stats,elo,surface_elo,last_match,matches_last7,updated_at)
        SELECT x.tour,x.player_name,x.matches_120,x.wins_120,x.losses_120,x.last10,x.surface_stats,x.elo,x.surface_elo,x.last_match,x.matches_last7,NOW()
        FROM jsonb_to_recordset($1::jsonb) AS x(tour text,player_name text,matches_120 int,wins_120 int,losses_120 int,last10 jsonb,surface_stats jsonb,elo numeric,surface_elo jsonb,last_match timestamptz,matches_last7 int)
        ON CONFLICT(tour,player_name) DO UPDATE SET matches_120=EXCLUDED.matches_120,wins_120=EXCLUDED.wins_120,losses_120=EXCLUDED.losses_120,last10=EXCLUDED.last10,surface_stats=EXCLUDED.surface_stats,elo=EXCLUDED.elo,surface_elo=EXCLUDED.surface_elo,last_match=EXCLUDED.last_match,matches_last7=EXCLUDED.matches_last7,updated_at=NOW()`,[JSON.stringify(verifiedProfileRows)]);
    }
    const oddsResult=await getTennisOddsForUpcoming(upcoming);
    const candidates = upcoming.filter(m=>verifiedPlayerKeys.has(`${m.tour}:${tennisNameKey(m.playerA)}`) && verifiedPlayerKeys.has(`${m.tour}:${tennisNameKey(m.playerB)}`)).map(m=>{
      const a=keyOf(m.tour,m.playerA), b=keyOf(m.tour,m.playerB), ra=ratingOf(ratings,a), rb=ratingOf(ratings,b);
      const recA=records.get(a)||{played:0,wins:0,losses:0,lastMatch:null,matches:[],surfaces:{},matchesLast7:0}, recB=records.get(b)||{played:0,wins:0,losses:0,lastMatch:null,matches:[],surfaces:{},matchesLast7:0};
      const modelSurface=String(m.surface||'unknown').toLowerCase();
      const useSurface=surfaceKnown(modelSurface) && (recA.surfaces[modelSurface]?.played||0)>=3 && (recB.surfaces[modelSurface]?.played||0)>=3;
      const adjustedSurfaceA=useSurface?ratingOf(surfaceRatings,surfaceKey(m.tour,m.playerA,modelSurface)):null;
      const adjustedSurfaceB=useSurface?ratingOf(surfaceRatings,surfaceKey(m.tour,m.playerB,modelSurface)):null;
      const effectiveRa=useSurface?(0.75*ra+0.25*adjustedSurfaceA):ra;
      const effectiveRb=useSurface?(0.75*rb+0.25*adjustedSurfaceB):rb;
      const raw=1/(1+Math.pow(10,(effectiveRb-effectiveRa)/400));
      const reliability=Math.min(1,Math.min(recA.played,recB.played)/12);
      const probabilityA=50+(raw*100-50)*reliability;
      const enough=recA.played>=8 && recB.played>=8;
      const pick=probabilityA>=50?m.playerA:m.playerB;
      const modelProbability=Math.max(50,Math.min(90,pick===m.playerA?probabilityA:100-probabilityA));
      const odds=oddsResult.odds.get(`${m.tour}:${m.id}`)||null;
      const marketProbability=odds?(pick===m.playerA?odds.playerAProbability:odds.playerBProbability):null;
      const probability=odds?Number((0.80*modelProbability+0.20*marketProbability).toFixed(1)):null;
      const selectedOdds=odds?(pick===m.playerA?odds.bestOddsA:odds.bestOddsB):null;
      const selectedBookmaker=odds?(pick===m.playerA?odds.bestBookmakerA:odds.bestBookmakerB):null;
      const edge=odds?Number((probability-marketProbability).toFixed(2)):null;
      const expectedValue=odds?Number(((probability/100)*selectedOdds-1).toFixed(4)):null;
      const surface=String(m.surface||'unknown').toLowerCase();
      const surfaceA=surfaceKnown(surface)?ratingOf(surfaceRatings,surfaceKey(m.tour,m.playerA,surface)):null;
      const surfaceB=surfaceKnown(surface)?ratingOf(surfaceRatings,surfaceKey(m.tour,m.playerB,surface)):null;
      const pair=[a,b].sort().join('|'), h2h=headToHead.get(pair)||{matches:0,aWins:0,bWins:0};
      const aIsFirst=pair.split('|')[0]===a;
      const daysSince=rec=>rec.lastMatch?Math.max(0,Math.floor((now.getTime()-rec.lastMatch.getTime())/86400000)):null;
      const form=rec=>rec.matches.slice(-5).map(x=>x.result).join('');
      return { fixtureId:`${m.source==='Live Tennis API'?'live-tennis-api':'espn-tennis'}:${m.tour}:${m.id}`,tour:m.tour,league:m.league,playerA:m.playerA,playerB:m.playerB,kickoff:m.date,surface:m.surface,
        market:'Vainqueur du match',pick,modelProbability:Number(modelProbability.toFixed(1)),playerAProbability:Number(probabilityA.toFixed(1)),
        marketProbability,probability,odds:selectedOdds,bookmakers:odds?.bookmakers||0,oddsSource:odds?.source||null,bookmaker:selectedBookmaker,edge,expectedValue,
        eloA:Math.round(ra),eloB:Math.round(rb),historyA:recA.played,historyB:recB.played,
        formA:form(recA),formB:form(recB),winsA120:recA.wins,lossesA120:recA.losses,winsB120:recB.wins,lossesB120:recB.losses,
        surfaceEloA:surfaceA===null?null:Math.round(surfaceA),surfaceEloB:surfaceB===null?null:Math.round(surfaceB),surfaceMatchesA:surfaceKnown(surface)?(recA.surfaces[surface]?.played||0):0,surfaceMatchesB:surfaceKnown(surface)?(recB.surfaces[surface]?.played||0):0,
        h2h120:{matches:h2h.matches,playerAWins:aIsFirst?h2h.aWins:h2h.bWins,playerBWins:aIsFirst?h2h.bWins:h2h.aWins},
        matchesLast7A:recA.matchesLast7,matchesLast7B:recB.matchesLast7,restDaysA:daysSince(recA),restDaysB:daysSince(recB),
        benchmarkContext:getOpenTennisBenchmark(openTennisStudies,m.tour,m.surface),
        rankingStatus:'non disponible via le flux ESPN utilisé',serveReturnStatus:'non disponible via le flux ESPN utilisé',
        dataQuality:enough?'minimum historique atteint':'historique insuffisant (8 matchs/joueur requis)',
        status:enough && odds && odds.bookmakers>=2 && probability>=65 && modelProbability>=65 && edge>=1.5 && expectedValue>0?'review_required':'analysis_only',
        publicationEligible:false,
        reason:!enough?'Échantillon historique insuffisant (8 matchs minimum par joueur).':
          !odds?'Cotes tennis vérifiées indisponibles ou événement non rapproché exactement.':
          odds.bookmakers<2?'Moins de deux bookmakers exploitables.':
          modelProbability<65?'Probabilité du modèle inférieure à 65 %.':
          probability<65?'Probabilité finale pondérée inférieure à 65 %.':
          edge<1.5?'Avantage statistique inférieur à 1,5 point.':
          expectedValue<=0?'Espérance mathématique non positive.':'Dossier transmis au contrôle Gemini.' };
    });
    let aiReview = { configured:!!process.env.GEMINI_API_KEY, status:'not_run', note:'Gemini est obligatoire avant toute publication automatique.' };
    const reviewable = candidates.filter(x=>x.status==='review_required').slice(0,10);
    if (reviewable.length && process.env.GEMINI_API_KEY) {
      try {
        const prompt = `Tu es le contrôleur qualité tennis de DICTATEUR PRONOS. Examine uniquement la cohérence des données et les risques évidents. N'invente aucune statistique, blessure, surface ou information. Ne modifie jamais les probabilités ni les cotes. Réponds en JSON strict: {"reviews":[{"fixtureId":"...","coherent":true,"risk":"faible|modere|eleve|indetermine","reason":"..."}]}. coherent=false si une donnée est douteuse, insuffisante ou incohérente. Dossiers: ${JSON.stringify(reviewable)}`;
        const raw=await generateGemini([{role:'user',parts:[{text:prompt}]}],{responseMimeType:'application/json',maxOutputTokens:1400},30000);
        const parsed=JSON.parse(raw.replace(/^```json\s*/i,'').replace(/```$/,'').trim());
        const byId=new Map((parsed.reviews||[]).map(x=>[String(x.fixtureId),x]));
        for (const c of candidates) if(byId.has(c.fixtureId)) c.gemini={...byId.get(c.fixtureId),probabilityUnchanged:true};
        aiReview={configured:true,status:'completed',reviewed:byId.size,note:'Gemini a contrôlé la cohérence ; il ne modifie ni les cotes ni les probabilités.'};
      } catch(e) { aiReview={configured:true,status:'unavailable',note:`Contrôle Gemini non effectué : ${String(e.message||e).slice(0,180)}`}; }
    }
    let tennisPublished=0;
    if (tennisAutoPublishReady() && aiReview.status==='completed') {
      const eligible=candidates.filter(c=>c.status==='review_required' && c.gemini?.coherent===true &&
        !['eleve','indetermine'].includes(String(c.gemini?.risk||'').toLowerCase()));
      for (const c of eligible) {
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('SELECT pg_advisory_xact_lock(58492024)');
          const usage=await getTennisDailyUsage(client);
          if (!usage.remaining || !isValidTodayFixture(c.kickoff)) { await client.query('ROLLBACK'); continue; }
          const inserted=await client.query(`INSERT INTO tickets
            (home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status,result_status,sport,source_fixture_id,confidence,markets)
            VALUES($1,$2,$3,$4,$5,$6,$7,FALSE,'published','pending','tennis',$8,$9,$10::jsonb)
            ON CONFLICT DO NOTHING RETURNING id`,
            [c.playerA,c.playerB,`${c.tour} — ${c.league||'Tennis'}`,c.kickoff,
             `${c.pick} vainqueur (${c.probability.toFixed(1)} %)`,
             `Pronostic tennis automatique. Modèle Elo${c.surfaceEloA!==null&&c.surfaceEloB!==null?' ajusté surface':''}: ${c.modelProbability.toFixed(1)} %. Consensus bookmakers sans marge: ${c.marketProbability.toFixed(1)} % (${c.bookmakers} bookmakers). Meilleure cote relevée: ${c.odds.toFixed(2)} chez ${c.bookmaker}. Probabilité finale: 80 % modèle + 20 % marché. Contrôle Gemini réussi. Risque: ${c.gemini.risk}.`,
             c.probability>=70,`tennis:${c.tour}:${c.fixtureId}`,
             c.probability,JSON.stringify([{market:'tennis_winner',label:`${c.pick} vainqueur`,pick:c.pick,probability:c.probability,odds:c.odds,bookmakers:c.bookmakers}])]);
          if(inserted.rowCount) tennisPublished++;
          await client.query('COMMIT');
        } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
        finally { client.release(); }
      }
    }
    const diagnostics={historyRows:allHistory.rowCount,historyFetched:historyEvents.length,upcomingFixtures:upcoming.slice(0,100).map(x=>({id:String(x.id),tour:x.tour,date:x.date,playerA:x.playerA,playerB:x.playerB,surface:x.surface||null,league:x.league||null,source:x.source||null,status:'scheduled'})),circuitNormalization:{anchoredRows:circuitAnchoredRows,conflictRowsExcluded:circuitConflictRowsExcluded,unverifiedRowsKeptOnOriginalTour:circuitUnverifiedRows,rowsUsedForProfiles:allHistoryRowsForEngine.length},playerProfilesBuilt:verifiedProfileRows.length,playerProfilesBeforeCircuitCheck:profileRows.length,playerProfilesByTour:{ATP:verifiedProfileRows.filter(x=>x.tour==='ATP').length,WTA:verifiedProfileRows.filter(x=>x.tour==='WTA').length},circuitVerification:circuitVerificationDiagnostics,openTennisData:{status:openTennisStudiesResult.status,error:openTennisStudiesResult.error,asOf:openTennisStudies?.asOf||null,licence:openTennisStudies?.licence||null,attribution:openTennisStudies?.attribution||null,serviceGames:openTennisStudies?.holdRate?.serviceGames||0,scope:'Statistiques agrégées globales par surface et circuit uniquement ; aucune statistique individuelle service/retour n’est déduite.',usedToAdjustProbabilities:false},liveTennisApi:{configured:!!process.env.LIVE_TENNIS_API_KEY,fixtureCount:liveApiFixtures.length,fixtureErrors:liveApiFixtureErrors,fixtureDiagnostics:typeof liveFixtureDiagnostics==='undefined'?[]:liveFixtureDiagnostics,fixturesToday:liveApiFixtures.filter(x=>doualaDateFor(x.date)===doualaDate()).length,nextFixture:liveApiFixtures.filter(x=>new Date(x.date)>now).sort((a,b)=>new Date(a.date)-new Date(b.date))[0]||null,usedAsUpcomingSource:'ESPN daily fixtures; Live Tennis API used for player identity verification'},surfaceCoverage:{hard:profileRows.filter(x=>x.surface_stats?.hard).length,clay:profileRows.filter(x=>x.surface_stats?.clay).length,grass:profileRows.filter(x=>x.surface_stats?.grass).length,unknownHistoryRows:allHistory.rows.filter(x=>!['hard','clay','grass'].includes(String(x.surface||'').toLowerCase())).length,note:'Aucune surface n’est inventée : les lignes sans surface fournie par ESPN restent unknown.'},historyFilterDiagnostics,historyRequests:historyRequestDiagnostics,failedTours,upcomingFetchStats:upcomingSettled.map((x,i)=>x.status==='fulfilled'?({tour:['ATP','WTA'][i],dateKey:x.value.dateKey,...x.value.stats}):({tour:['ATP','WTA'][i],error:x.reason.message})),upcomingFetchErrors:upcomingSettled.map((x,i)=>x.status==='rejected'?`${['ATP','WTA'][i]}: ${x.reason.message}`:null).filter(Boolean),aiReview,
      publicationPolicy:tennisAutoPublishReady()?'Publication protégée : modèle >=65 %, probabilité finale >=65 %, historique >=8 matchs/joueur, deux bookmakers minimum, edge >=1,5 point, espérance positive et veto Gemini.':'Publication automatique suspendue tant que les trois clés requises ou l’autorisation globale ne sont pas actives.'};
    await pool.query(`INSERT INTO tennis_engine_runs(source,history_imported,upcoming_count,candidates,diagnostics)
      VALUES($5, $1,$2,$3::jsonb,$4::jsonb)`,[imported,upcoming.length,JSON.stringify(candidates),JSON.stringify(diagnostics),process.env.LIVE_TENNIS_API_KEY?'ESPN + Live Tennis API':'ESPN']);
    Object.assign(tennisEngineState,{lastRun:new Date().toISOString(),historyImported:imported,upcoming:upcoming.length,candidates:candidates.length,publicationEnabled:tennisAutoPublishReady()});
    return {ok:true,historyImported:imported,historyAvailable:allHistory.rowCount,upcoming:upcoming.length,candidates,tennisPublished,diagnostics};
  } catch(error) {
    tennisEngineState.lastError=String(error.message||error); throw error;
  } finally { tennisEngineState.running=false; }
}

// TheSportsDB : source complémentaire de calendrier (clé publique gratuite 123).
// Elle fournit des rencontres, mais pas les statistiques de forme ni les cotes requises.
const theSportsDbCache = new Map();
async function getTheSportsDbTodayFixtures() {
  const today = doualaDate();
  const cacheKey = `soccer:${today}`;
  const cached = theSportsDbCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const url = `https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=${encodeURIComponent(today)}&s=Soccer`;
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'DICTATEUR-PRONOS/1.0' },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`TheSportsDB HTTP ${response.status}`);
  const payload = await response.json();
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const fixtures = events.map(event => {
    const id = event.idEvent || event.id;
    const home = event.strHomeTeam || event.homeTeam;
    const away = event.strAwayTeam || event.awayTeam;
    const timestamp = event.strTimestamp || event.timestamp || null;
    // Sans horodatage fiable, on ne fabrique pas d'heure de coup d'envoi.
    const kickoff = timestamp ? new Date(timestamp) : null;
    if (!id || !home || !away || !kickoff || !Number.isFinite(kickoff.getTime())) return null;
    return {
      fixture: { id: `thesportsdb:${id}`, date: kickoff.toISOString(), status: { short: 'NS' } },
      teams: { home: { id: home, name: home }, away: { id: away, name: away } },
      goals: { home: null, away: null },
      league: { name: event.strLeague || event.strLeagueName || 'Football' },
      source: 'TheSportsDB'
    };
  }).filter(Boolean).filter(item =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year:'numeric', month:'2-digit', day:'2-digit' }).format(new Date(item.fixture.date)) === today &&
    new Date(item.fixture.date) > new Date()
  );
  const unique = [...new Map(fixtures.map(item => [String(item.fixture.id), item])).values()]
    .sort((a,b) => new Date(a.fixture.date) - new Date(b.fixture.date));
  theSportsDbCache.set(cacheKey, { data: unique, expiresAt: Date.now() + 10 * 60 * 1000 });
  return unique;
}

async function getEspnTodayFootballFixtures() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const date = parts.find(p => p.type === 'year').value + parts.find(p => p.type === 'month').value + parts.find(p => p.type === 'day').value;
  const primaryUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${date}`;
  const primary = await fetch(primaryUrl, {
    headers: { 'User-Agent': 'DictateurPronos/1.2', 'Accept': 'application/json' },
    signal: AbortSignal.timeout(10000)
  });
  if (!primary.ok) throw new Error(`ESPN scoreboard HTTP ${primary.status}`);
  let rows = parseEspnEvents(await primary.json(), 'Football international');
  if (!rows.length) {
    const settled = await Promise.allSettled(FOOTBALL_LEAGUES.map(async ([code, label]) => {
      const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${code}/scoreboard?dates=${date}`, {
        headers: { 'User-Agent': 'DictateurPronos/1.2', 'Accept': 'application/json' },
        signal: AbortSignal.timeout(7000)
      });
      if (!response.ok) throw new Error(`ESPN ${code} HTTP ${response.status}`);
      return parseEspnEvents(await response.json(), label);
    }));
    rows = settled.flatMap(x => x.status === 'fulfilled' ? x.value : []);
  }
  const unique = new Map();
  for (const row of rows) {
    if (!row.date || new Date(row.date) <= new Date() || !row.home || !row.away) continue;
    unique.set(String(row.id), {
      fixture: { id: `espn:${row.id}`, date: row.date, status: { short: 'NS' } },
      teams: { home: { id: null, name: row.home }, away: { id: null, name: row.away } },
      league: { name: row.league || 'Football' },
      goals: { home: null, away: null },
      source: 'ESPN'
    });
  }
  return [...unique.values()].sort((a,b) => new Date(a.fixture.date) - new Date(b.fixture.date));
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

// Le moteur utilise exclusivement les fournisseurs sportifs collectifs configurés.
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function probabilityNumber(value) {
  if (value === null || value === undefined) return null;
  const n = Number(String(value).replace('%', '').replace(',', '.').trim());
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}
function summarizeRecentForm(rows, teamId) {
  const allFinishedGames = (rows || [])
    .filter(x => ['FT','AET','PEN'].includes(String(x.fixture?.status?.short || '').toUpperCase()))
    .filter(x => Number.isFinite(Number(x.goals?.home)) && Number.isFinite(Number(x.goals?.away)) && x.fixture?.date && Number.isFinite(new Date(x.fixture.date).getTime()))
    .sort((a, b) => new Date(b.fixture.date) - new Date(a.fixture.date));
  const games = allFinishedGames.slice(0, 5);
  let wins = 0, draws = 0, losses = 0, goalsFor = 0, goalsAgainst = 0;
  let cleanSheets = 0, failedToScore = 0, over15 = 0, over25 = 0, over35 = 0, bothScored = 0;
  const venue = {
    home: { played: 0, goalsFor: 0, goalsAgainst: 0, points: 0, wins: 0, draws: 0, losses: 0 },
    away: { played: 0, goalsFor: 0, goalsAgainst: 0, points: 0, wins: 0, draws: 0, losses: 0 }
  };
  const sequence = [];
  const matchDates = [];
  const goalsByMatch = [];
  for (const game of games) {
    const isHome = String(game.teams?.home?.id) === String(teamId);
    const own = Number(isHome ? game.goals?.home : game.goals?.away);
    const opp = Number(isHome ? game.goals?.away : game.goals?.home);
    if (!Number.isFinite(own) || !Number.isFinite(opp)) continue;
    goalsFor += own; goalsAgainst += opp;
    const matchDate = game.fixture?.date ? new Date(game.fixture.date) : null;
    if (matchDate && Number.isFinite(matchDate.getTime())) matchDates.push(matchDate);
    goalsByMatch.push(own);
    if (opp === 0) cleanSheets++;
    if (own === 0) failedToScore++;
    if (own + opp >= 2) over15++;
    if (own + opp >= 3) over25++;
    if (own + opp >= 4) over35++;
    if (own > 0 && opp > 0) bothScored++;
    const side = venue[isHome ? 'home' : 'away'];
    side.played++; side.goalsFor += own; side.goalsAgainst += opp;
    if (own > opp) {
      wins++; sequence.push('V'); side.wins++; side.points += 3;
    } else if (own === opp) {
      draws++; sequence.push('N'); side.draws++; side.points++;
    } else {
      losses++; sequence.push('D'); side.losses++;
    }
  }
  const n = wins + draws + losses;
  const pct = count => n ? +(count * 100 / n).toFixed(1) : null;
  for (const side of Object.values(venue)) {
    side.avgFor = side.played ? +(side.goalsFor / side.played).toFixed(2) : null;
    side.avgAgainst = side.played ? +(side.goalsAgainst / side.played).toFixed(2) : null;
    side.pointsPerGame = side.played ? +(side.points / side.played).toFixed(2) : null;
  }
  return {
    played:n, wins, draws, losses, sequence, goalsFor, goalsAgainst,
    _games: allFinishedGames,
    latestMatchDate: matchDates.length ? new Date(Math.max(...matchDates.map(d => d.getTime()))).toISOString() : null,
    daysSinceLastMatch: matchDates.length ? Math.max(0, Math.floor((Date.now() - Math.max(...matchDates.map(d => d.getTime()))) / 86400000)) : null,
    scoringConsistency: n ? +((goalsByMatch.filter(g => g > 0).length / n) * 100).toFixed(1) : null,
    goalScoringVariance: n ? +(goalsByMatch.reduce((sum, g) => sum + Math.pow(g - goalsFor / n, 2), 0) / n).toFixed(2) : null,
    avgFor:n ? +(goalsFor/n).toFixed(2) : null,
    avgAgainst:n ? +(goalsAgainst/n).toFixed(2) : null,
    avgTotalGoals:n ? +((goalsFor+goalsAgainst)/n).toFixed(2) : null,
    goalDifference:goalsFor-goalsAgainst,
    points:n ? wins*3+draws : 0,
    pointsPerGame:n ? +((wins*3+draws)/n).toFixed(2) : null,
    winRate:pct(wins), drawRate:pct(draws), lossRate:pct(losses),
    cleanSheets, cleanSheetRate:pct(cleanSheets), failedToScore,
    over15, over25, over35, bothScored,
    over15Rate:pct(over15), over25Rate:pct(over25), over35Rate:pct(over35), bothScoredRate:pct(bothScored),
    homePlayed:venue.home.played, awayPlayed:venue.away.played, venue
  };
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
// OpenLigaDB : source communautaire gratuite, sans clé. Les données sont
// réutilisées depuis le cache pour respecter la limite publique de requêtes.
const openLigaCache = new Map();
const OPENLIGA_BASE = 'https://api.openligadb.de';
const OPENLIGA_DEFAULT_LEAGUES = ['bl1','bl2','bl3','dfb','cl','el','pl','sa','pd','fl1','ded','bel','por','bsa'];
async function openLigaGet(pathname, ttlMs = 6 *  60 * 60 * 1000) {
  const cached = openLigaCache.get(pathname);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const response = await fetch(`${OPENLIGA_BASE}${pathname}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`OpenLigaDB HTTP ${response.status}`);
  const data = await response.json();
  openLigaCache.set(pathname, { data, expiresAt: Date.now() + ttlMs });
  return data;
}
function openLigaFinalScore(match) {
  const results = Array.isArray(match.matchResults) ? match.matchResults : [];
  const finalResult = results.find(r => /end(ergebnis)?|final/i.test(String(r.resultName || '')))
    || results.find(r => Number(r.resultTypeID) === 2)
    || results.slice().sort((a,b) => Number(b.resultOrderID || 0) - Number(a.resultOrderID || 0))[0];
  if (!finalResult) return null;
  const home = Number(finalResult.pointsTeam1), away = Number(finalResult.pointsTeam2);
  return Number.isFinite(home) && Number.isFinite(away) ? { home, away } : null;
}
function normalizeOpenLigaMatch(match) {
  const score = openLigaFinalScore(match);
  const date = match.matchDateTimeUTC || match.matchDateTime;
  if (!date || !match.team1?.teamName || !match.team2?.teamName) return null;
  return {
    fixture: { id: `openligadb:${match.matchID}`, date, status: { short: match.matchIsFinished && score ? 'FT' : 'NS' } },
    teams: { home: { id: match.team1.teamName, name: match.team1.teamName }, away: { id: match.team2.teamName, name: match.team2.teamName } },
    goals: { home: score?.home ?? null, away: score?.away ?? null },
    league: { name: match.leagueName || match.leagueShortcut || 'Compétition OpenLigaDB' },
    source: 'OpenLigaDB'
  };
}
async function getOpenLigaTeamForm(teamName) {
  if (!teamName || process.env.OPENLIGADB_ENABLED !== 'true') return null;
  const path = `/getmatchesbyteam/${encodeURIComponent(teamName)}/16/0`;
  const raw = await openLigaGet(path);
  const normalized = (Array.isArray(raw) ? raw : []).map(normalizeOpenLigaMatch).filter(Boolean);
  const resolvedTeamId = resolveTeamIdForRows(normalized, teamName);
  if (!resolvedTeamId) {
    console.info(`[OpenLigaDB] Équipe ${teamName} non reconnue dans les résultats retournés.`);
    return null;
  }
  const form = summarizeRecentForm(normalized, resolvedTeamId);
  return form.played > 0 ? { ...form, source: 'OpenLigaDB' } : null;
}
async function getOpenLigaTodayFixtures() {
  if (process.env.OPENLIGADB_ENABLED !== 'true') return [];
  const season = currentFootballSeason();
  const configured = String(process.env.OPENLIGADB_LEAGUES || OPENLIGA_DEFAULT_LEAGUES.join(','))
    .split(',').map(x => x.trim().toLowerCase()).filter(Boolean).slice(0, 20);
  const available = await openLigaGet(`/getavailableleagues/${season}`);
  const availableShortcuts = new Set((Array.isArray(available) ? available : []).map(x => String(x.leagueShortcut || '').toLowerCase()));
  const shortcuts = configured.filter(x => availableShortcuts.has(x));
  const batches = await Promise.allSettled(shortcuts.map(shortcut => openLigaGet(`/getmatchdata/${encodeURIComponent(shortcut)}/${season}`)));
  const today = doualaDate();
  const fixtures = [];
  for (const batch of batches) {
    if (batch.status !== 'fulfilled' || !Array.isArray(batch.value)) continue;
    for (const raw of batch.value) {
      const item = normalizeOpenLigaMatch(raw);
      if (!item || item.fixture.status.short === 'FT') continue;
      const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year:'numeric', month:'2-digit', day:'2-digit' }).format(new Date(item.fixture.date));
      if (localDate === today && new Date(item.fixture.date) > new Date()) fixtures.push(item);
    }
  }
  const unique = new Map(fixtures.map(x => [String(x.fixture.id), x]));
  return [...unique.values()].sort((a,b) => new Date(a.fixture.date) - new Date(b.fixture.date));
}
// SportScore : API gratuite sans clé, avec attribution visible obligatoire.
// Conditions annoncées par le fournisseur : badge/lien "Powered by SportScore".
const sportScoreCache = new Map();
const sportScoreHealth = { lastSuccess: null, lastError: null, lastRequest: null };
const SPORT_SCORE_BASE = 'https://sportscore.com';
async function sportScoreGet(pathname, ttlMs = 2 * 60 * 1000) {
  const cached = sportScoreCache.get(pathname);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  sportScoreHealth.lastRequest = new Date().toISOString();
  try {
    const response = await fetch(`${SPORT_SCORE_BASE}${pathname}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'DICTATEUR-PRONOS/1.0 (data attribution: SportScore)' },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error(`SportScore HTTP ${response.status}`);
    const data = await response.json();
    sportScoreCache.set(pathname, { data, expiresAt: Date.now() + ttlMs });
    sportScoreHealth.lastSuccess = new Date().toISOString();
    sportScoreHealth.lastError = null;
    return data;
  } catch (error) {
    sportScoreHealth.lastError = String(error.message || error).slice(0, 240);
    throw error;
  }
}
function sportScoreTeamName(team) {
  if (typeof team === 'string') return team;
  return team?.name || team?.team_name || team?.displayName || team?.shortName || team?.title || null;
}
function sportScoreScore(match, side) {
  const key = side === 'home' ? 'home' : 'away';
  const candidates = [
    match?.score?.[key], match?.scores?.[key], match?.result?.[key],
    match?.[`${key}_score`], match?.[`${key}Score`],
    match?.[`${key}_team_score`]
  ];
  for (const value of candidates) {
    const n = Number(typeof value === 'object' ? (value?.total ?? value?.current ?? value?.score) : value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}
function normalizeSportScoreMatch(match) {
  const homeRaw = match?.home_team || match?.homeTeam || match?.teams?.home || match?.home;
  const awayRaw = match?.away_team || match?.awayTeam || match?.teams?.away || match?.away;
  const homeName = sportScoreTeamName(homeRaw);
  const awayName = sportScoreTeamName(awayRaw);
  const date = match?.date || match?.kickoff || match?.start_time || match?.startTime || match?.match_date || match?.datetime;
  const rawId = match?.id || match?.match_id || match?.event_id || match?.slug;
  if (!homeName || !awayName || !date || !rawId || !Number.isFinite(new Date(date).getTime())) return null;
  const statusText = String(match?.status?.short || match?.status?.name || match?.status || match?.state || '').toLowerCase();
  const homeGoals = sportScoreScore(match, 'home');
  const awayGoals = sportScoreScore(match, 'away');
  const finished = /finished|full.?time|ft|ended|complete|result/.test(statusText) || (homeGoals !== null && awayGoals !== null && new Date(date).getTime() < Date.now() - 3 * 60 * 60 * 1000);
  const live = /live|in.?play|half.?time|1h|2h/.test(statusText);
  return {
    fixture: { id: `sportscore:${rawId}`, date: new Date(date).toISOString(), status: { short: finished ? 'FT' : (live ? 'LIVE' : 'NS') } },
    teams: { home: { id: homeName, name: homeName }, away: { id: awayName, name: awayName } },
    goals: { home: homeGoals, away: awayGoals },
    league: { name: match?.competition?.name || match?.league?.name || match?.competition_name || match?.league_name || 'Football' },
    source: 'SportScore'
  };
}
async function getSportScoreTodayFixtures() {
  const payload = await sportScoreGet('/api/widget/matches/?sport=football&limit=50');
  const raw = Array.isArray(payload) ? payload : (payload.matches || payload.data?.matches || payload.data || []);
  const today = doualaDate();
  const rows = (Array.isArray(raw) ? raw : []).map(normalizeSportScoreMatch).filter(Boolean);
  return rows.filter(item => {
    const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year:'numeric', month:'2-digit', day:'2-digit' }).format(new Date(item.fixture.date));
    return localDate === today && item.fixture.status.short !== 'FT' && new Date(item.fixture.date) > new Date();
  }).sort((a,b) => new Date(a.fixture.date) - new Date(b.fixture.date));
}
async function getSportScoreTeamForm(teamName) {
  if (process.env.SPORTSCORE_ENABLED !== 'true' || !teamName) return null;
  const slug = String(teamName).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const payload = await sportScoreGet(`/api/widget/team/?sport=football&slug=${encodeURIComponent(slug)}&limit=30`);
  const raw = Array.isArray(payload) ? payload : (payload.matches || payload.fixtures || payload.data?.matches || payload.data?.fixtures || payload.data || []);
  const rows = (Array.isArray(raw) ? raw : []).map(normalizeSportScoreMatch).filter(Boolean);
  const resolvedTeamId = resolveTeamIdForRows(rows, teamName);
  if (!resolvedTeamId) return null;
  const form = summarizeRecentForm(rows, resolvedTeamId);
  return form.played > 0 ? { ...form, source: 'SportScore' } : null;
}
// TheSportsDB peut aussi fournir un historique de résultats par équipe.
// Le cache évite de répéter les recherches et respecte les limites de la clé gratuite.
const theSportsDbTeamCache = new Map();
let theSportsDbQueue = Promise.resolve();
let theSportsDbLastCallAt = 0;
const THESPORTSDB_MIN_GAP_MS = 1800;
let theSportsDbPausedUntil = 0;
async function theSportsDbJson(pathname, ttlMs = 12 * 60 * 60 * 1000) {
  if (Date.now() < theSportsDbPausedUntil) throw new Error(`TheSportsDB temporairement suspendu après limitation HTTP 429 (reprise dans ${Math.ceil((theSportsDbPausedUntil-Date.now())/60000)} min)`);
  const cacheKey = `history:${pathname}`;
  const cached = theSportsDbTeamCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const task = async () => {
    const secondCheck = theSportsDbTeamCache.get(cacheKey);
    if (secondCheck && secondCheck.expiresAt > Date.now()) return secondCheck.data;
    const pause = Math.max(0, THESPORTSDB_MIN_GAP_MS - (Date.now() - theSportsDbLastCallAt));
    if (pause) await wait(pause);
    theSportsDbLastCallAt = Date.now();
    const response = await fetch(`https://www.thesportsdb.com/api/v1/json/123/${pathname}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'DICTATEUR-PRONOS/1.0' },
      signal: AbortSignal.timeout(12000)
    });
    if (response.status === 429) { theSportsDbPausedUntil = Date.now() + 15 * 60 * 1000; throw new Error('TheSportsDB HTTP 429 : pause globale de 15 minutes'); }
    if (!response.ok) throw new Error(`TheSportsDB historique HTTP ${response.status}`);
    const data = await response.json();
    theSportsDbTeamCache.set(cacheKey, { data, expiresAt: Date.now() + ttlMs });
    return data;
  };
  const pending = theSportsDbQueue.then(task, task);
  theSportsDbQueue = pending.catch(() => {});
  return pending;
}
function normalizeTheSportsDbPastEvent(event) {
  const homeId = event?.idHomeTeam || event?.id_home_team || event?.homeTeam?.id;
  const awayId = event?.idAwayTeam || event?.id_away_team || event?.awayTeam?.id;
  const homeName = event?.strHomeTeam || event?.homeTeam?.strTeam || event?.homeTeam?.name;
  const awayName = event?.strAwayTeam || event?.awayTeam?.strTeam || event?.awayTeam?.name;
  const dateText = event?.strTimestamp || event?.dateEvent || event?.strDate;
  const date = dateText ? new Date(dateText) : null;
  const rawHomeScore = event?.intHomeScore ?? event?.homeScore;
  const rawAwayScore = event?.intAwayScore ?? event?.awayScore;
  if (rawHomeScore === null || rawHomeScore === undefined || rawHomeScore === '' || rawAwayScore === null || rawAwayScore === undefined || rawAwayScore === '') return null;
  const homeScore = Number(rawHomeScore);
  const awayScore = Number(rawAwayScore);
  if (!homeId || !awayId || !homeName || !awayName || !date || !Number.isFinite(date.getTime()) ||
      !Number.isInteger(homeScore) || !Number.isInteger(awayScore) || homeScore < 0 || awayScore < 0) return null;
  return {
    fixture: { id: `thesportsdb:${event.idEvent || event.id || `${homeId}-${awayId}-${date.toISOString()}`}`, date: date.toISOString(), status: { short: 'FT' } },
    teams: { home: { id: String(homeId), name: homeName }, away: { id: String(awayId), name: awayName } },
    goals: { home: homeScore, away: awayScore },
    league: { name: event.strLeague || 'Football' },
    source: 'TheSportsDB'
  };
}
async function getTheSportsDbTeamForm(teamName) {
  if (!teamName) return null;
  const search = await theSportsDbJson(`searchteams.php?t=${encodeURIComponent(teamName)}`);
  const teams = Array.isArray(search?.teams) ? search.teams : [];
  const wanted = normalizeOddsText(teamName);
  const team = teams.find(row => normalizeOddsText(row.strTeam) === wanted) ||
    teams.find(row => normalizeOddsText(row.strTeam || '').includes(wanted) || wanted.includes(normalizeOddsText(row.strTeam || '')));
  if (!team?.idTeam) {
    console.info(`[TheSportsDB] Équipe introuvable pour les statistiques : ${teamName}.`);
    return null;
  }
  const history = await theSportsDbJson(`eventslast.php?id=${encodeURIComponent(team.idTeam)}`);
  const events = Array.isArray(history?.results) ? history.results : Array.isArray(history?.results?.event) ? history.results.event : Array.isArray(history?.events) ? history.events : [];
  const rows = events.map(normalizeTheSportsDbPastEvent).filter(Boolean);
  const form = summarizeRecentForm(rows, String(team.idTeam));
  console.info(`[TheSportsDB] Historique ${teamName} : ${form.played}/5 résultat(s) terminé(s) exploitables.`);
  return form.played > 0 ? { ...form, source: 'TheSportsDB' } : null;
}

// Protection globale Sportmonks : les recherches d'équipes, historiques et calendriers
// partagent le même quota. Les appels sont sérialisés et un HTTP 429 suspend
// toutes les routes Sportmonks jusqu'au Retry-After (ou 1 h par défaut).
let sportmonksPausedUntil = 0;
let sportmonksRequestQueue = Promise.resolve();
let sportmonksLastRequestAt = 0;
function sportmonksRetryDelayMs(response) {
  const raw = response?.headers?.get?.('retry-after');
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(24 * 60 * 60 * 1000, seconds * 1000);
    const date = Date.parse(raw);
    if (Number.isFinite(date) && date > Date.now()) return Math.min(24 * 60 * 60 * 1000, date - Date.now());
  }
  // La documentation Sportmonks indique un reset horaire après dépassement.
  return 60 * 60 * 1000;
}
async function sportmonksFetch(url, timeoutMs = 15000) {
  const run = async () => {
    if (Date.now() < sportmonksPausedUntil) {
      throw new Error(`Sportmonks temporairement suspendu après HTTP 429 (reprise dans ${Math.ceil((sportmonksPausedUntil-Date.now())/60000)} min)`);
    }
    const wait = Math.max(0, 800 - (Date.now() - sportmonksLastRequestAt));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    if (Date.now() < sportmonksPausedUntil) {
      throw new Error(`Sportmonks temporairement suspendu après HTTP 429 (reprise dans ${Math.ceil((sportmonksPausedUntil-Date.now())/60000)} min)`);
    }
    sportmonksLastRequestAt = Date.now();
    const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 429) {
      sportmonksPausedUntil = Date.now() + sportmonksRetryDelayMs(response);
      console.warn(`[Sportmonks] HTTP 429 : toutes les requêtes suspendues jusqu'à ${new Date(sportmonksPausedUntil).toISOString()}.`);
    }
    return response;
  };
  const task = sportmonksRequestQueue.then(run, run);
  sportmonksRequestQueue = task.then(() => undefined, () => undefined);
  return task;
}

// Résolution réelle des équipes Sportmonks par nom (API v3 /teams/search/{name}).
// Les résultats positifs et négatifs sont mis en cache 12 h pour limiter les appels.
const sportmonksTeamSearchCache = new Map();
async function resolveSportmonksTeamId(teamName) {
  const token = String(process.env.SPORTMONKS_API_TOKEN || '').trim();
  if (!token || !teamName) return null;
  const cacheKey = normalizeClubName(teamName);
  if (!cacheKey) return null;
  const cached = sportmonksTeamSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.id;
  const url = new URL(`https://api.sportmonks.com/v3/football/teams/search/${encodeURIComponent(String(teamName).trim())}`);
  url.searchParams.set('api_token', token);
  url.searchParams.set('per_page', '50');
  const response = await sportmonksFetch(url, 10000);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.message || payload?.error || '';
    throw new Error(`Sportmonks recherche équipe HTTP ${response.status}${detail ? ` : ${String(detail).slice(0,120)}` : ''}`);
  }
  const rows = Array.isArray(payload.data) ? payload.data : [];
  const wanted = normalizeClubName(teamName);
  // Priorité au nom normalisé exact. Une correspondance partielle n'est admise
  // que si elle est unique, afin d'éviter de confondre deux clubs homonymes.
  const exact = rows.filter(row => normalizeClubName(row?.name) === wanted && row?.id);
  let chosen = exact.length === 1 ? exact[0] : null;
  if (!chosen && exact.length === 0) {
    const fuzzy = rows.filter(row => row?.id && clubNamesMatch(row?.name, teamName));
    if (fuzzy.length === 1) chosen = fuzzy[0];
  }
  const id = chosen?.id ? String(chosen.id) : null;
  sportmonksTeamSearchCache.set(cacheKey, { id, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
  if (id) console.info(`[Sportmonks] Identifiant résolu ${teamName} : ${id} (${chosen.name}).`);
  else console.info(`[Sportmonks] Aucun résultat unique et fiable pour ${teamName}.`);
  return id;
}

// Historique Sportmonks : les rencontres sont récupérées directement par identifiant d'équipe.
// Cache de 6 h pour limiter les appels et éviter de solliciter les autres sources inutilement.
const sportmonksTeamFormCache = new Map();
async function getSportmonksTeamForm(teamId, teamName) {
  const token = String(process.env.SPORTMONKS_API_TOKEN || '').trim();
  const rawTeamId = String(teamId || '').replace(/^sportmonks-team:/, '');
  if (!token || !/^\d+$/.test(rawTeamId)) return null;
  const cacheKey = rawTeamId;
  const cached = sportmonksTeamFormCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const from = doualaDateOffset(-180);
  const to = doualaDateOffset(-1);
  const url = new URL(`https://api.sportmonks.com/v3/football/fixtures/between/${from}/${to}/${encodeURIComponent(rawTeamId)}`);
  url.searchParams.set('api_token', token);
  url.searchParams.set('include', 'participants;scores;state;league');
  url.searchParams.set('per_page', '50');
  url.searchParams.set('order', 'desc');
  const response = await sportmonksFetch(url, 15000);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.message || payload?.error || '';
    throw new Error(`Sportmonks historique HTTP ${response.status}${detail ? ` : ${String(detail).slice(0,160)}` : ''}`);
  }
  const rawRows = Array.isArray(payload.data) ? payload.data : (payload.data ? [payload.data] : []);
  const rows = rawRows.map(row => {
    const participants = Array.isArray(row.participants) ? row.participants : [];
    const home = participants.find(x => String(x.meta?.location || '').toLowerCase() === 'home');
    const away = participants.find(x => String(x.meta?.location || '').toLowerCase() === 'away');
    const scores = Array.isArray(row.scores) ? row.scores : [];
    const current = scores.filter(x => String(x.description || '').toUpperCase() === 'CURRENT');
    const homeScore = current.find(x => String(x.score?.participant || '').toLowerCase() === 'home')?.score?.goals;
    const awayScore = current.find(x => String(x.score?.participant || '').toLowerCase() === 'away')?.score?.goals;
    const status = String(row.state?.short_code || row.state?.developer_name || '').toUpperCase();
    if (!home?.id || !away?.id || homeScore == null || awayScore == null || !['FT','AET','PEN'].includes(status)) return null;
    return {
      fixture: { id: `sportmonks:${row.id}`, date: row.starting_at, status: { short: status } },
      teams: { home: { id: `sportmonks-team:${home.id}`, name: home.name }, away: { id: `sportmonks-team:${away.id}`, name: away.name } },
      goals: { home: Number(homeScore), away: Number(awayScore) },
      league: { name: row.league?.name || 'Football' }, source: 'Sportmonks'
    };
  }).filter(Boolean);
  const form = summarizeRecentForm(rows, `sportmonks-team:${rawTeamId}`);
  const result = form.played > 0 ? { ...form, source: 'Sportmonks' } : null;
  sportmonksTeamFormCache.set(cacheKey, { data: result, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
  console.info(`[Sportmonks] Historique ${teamName || rawTeamId} : ${form.played}/5 résultat(s) terminé(s) exploitables.`);
  return result;
}

// Normalisation commune des noms de clubs pour éviter les doublons dus aux
// suffixes de présentation (FC, AFC, CF, SC, Club) entre fournisseurs.
function baseNormalizeClubName(value) {
  // Normalisation de base commune à tous les fournisseurs.
  return normalizeOddsText(value)
    .replace(/\./g, '')
    .replace(/'/g, ' ')
    .replace(/\b(?:fc|afc|cf|sc|club)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
// Alias explicites des clubs dont le nom varie selon les calendriers et APIs.
// La forme canonique sert uniquement au rapprochement : le nom d'origine est conservé.
const CLUB_ALIAS_GROUPS = [
  // Clubs suivis dans les historiques récents et leurs variantes fournisseurs.
  ['hearts', 'heart of midlothian', 'heart of midlothian fc'],
  ['hibernian', 'hibs', 'hibernian fc'],
  ['sint-truidense', 'sint-truiden', 'stvv', 'sint-truidense vv', 'sint truiden vv', 'st truiden'],
  ['anderlecht', 'rsc anderlecht', 'rsc anderlecht fc'],
  // Clubs rencontrés dans les calendriers GOAL API et les compétitions internationales.
  ['al nassr', 'al-nassr', 'al nassr fc', 'al-nassr fc'],
  ['al wasl', 'al-wasl', 'al wasl fc'],
  ['modena', 'modena fc', 'modena football club'],
  ['palermo', 'palermo fc', 'us citta di palermo'],
  ['vicenza', 'lr vicenza', 'l r vicenza'],
  ['arezzo', 'ss arezzo'],
  // Écosse : adversaires fréquents de Hearts et Hibernian.
  ['celtic', 'celtic fc'], ['rangers', 'rangers fc'],
  ['aberdeen', 'aberdeen fc'], ['dundee united', 'dundee united fc'],
  ['dundee', 'dundee fc'], ['st mirren', 'saint mirren', 'st mirren fc'],
  ['motherwell', 'motherwell fc'], ['kilmarnock', 'kilmarnock fc'],
  ['livingston', 'livingston fc'], ['ross county', 'ross county fc'],
  ['st johnstone', 'saint johnstone', 'st johnstone fc'],
  ['falkirk', 'falkirk fc'],
  // Belgique : adversaires fréquents d'Anderlecht et de Sint-Truidense.
  ['club brugge', 'club brugge kv', 'brugge'], ['genk', 'krc genk', 'krc genk fc'],
  ['gent', 'kaa gent', 'ka gent', 'kaa gent fc'],
  ['royal antwerp', 'royal antwerp fc', 'antwerp'],
  ['union saint-gilloise', 'union sg', 'royal union saint-gilloise', 'union saint gilloise'],
  ['standard liege', 'standard de liege', 'standard liege fc'],
  ['charleroi', 'sporting charleroi', 'sporting charleroi fc'],
  ['mechelen', 'kv mechelen'], ['cercle brugge', 'cercle brugge ksv'],
  ['westerlo', 'kvc westerlo'], ['oh leuven', 'oud-heverlee leuven', 'oud heverlee leuven'],
  ['kortrijk', 'kv kortrijk'], ['eupen', 'k as eupen'],
  ['beerschot', 'k beerschot va'], ['dender', 'fcv dender eh'],
  // Angleterre : harmonisation des adversaires des clubs de Premier League.
  ['manchester city', 'man city'], ['manchester united', 'man united', 'man utd'],
  ['tottenham hotspur', 'tottenham', 'spurs'], ['newcastle united', 'newcastle'],
  ['west ham united', 'west ham'], ['wolverhampton wanderers', 'wolves'],
  ['brighton and hove albion', 'brighton'], ['nottingham forest', 'nottm forest'],
  ['leicester city', 'leicester'], ['ipswich town', 'ipswich'],
  ['coventry city', 'coventry'], ['nottingham forest', 'forest', 'nottm forest'],
  ['hull city', 'hull'], ['sheffield united', 'sheffield utd'], ['leeds united', 'leeds'],
  ['luton town', 'luton'], ['southampton', 'southampton fc'],
  ['burnley', 'burnley fc'], ['everton', 'everton fc'],
  ['liverpool', 'liverpool fc'], ['arsenal', 'arsenal fc'],
  ['chelsea', 'chelsea fc'], ['aston villa', 'aston villa fc'],
  ['crystal palace', 'crystal palace fc'], ['brentford', 'brentford fc'],
  ['fulham', 'fulham fc'], ['bournemouth', 'afc bournemouth']
];
const CLUB_ALIAS_LOOKUP = new Map();
for (const group of CLUB_ALIAS_GROUPS) {
  const canonical = baseNormalizeClubName(group[0]);
  for (const alias of group) CLUB_ALIAS_LOOKUP.set(baseNormalizeClubName(alias), canonical);
}
function normalizeClubName(value) {
  const base = baseNormalizeClubName(value)
    .replace(/\b(?:utd)\b/g, 'united')
    .replace(/\b(?:ath)\b/g, 'athletic')
    .replace(/\b(?:dep)\b/g, 'deportivo')
    .replace(/\b(?:st)\b/g, 'saint')
    .replace(/\s+/g, ' ').trim();
  return CLUB_ALIAS_LOOKUP.get(base) || base;
}

// Rapprochement prudent entre noms de clubs provenant de fournisseurs différents.
// Les identifiants API ne sont jamais comparés entre fournisseurs : on utilise
// les noms normalisés, les alias explicites et un score de tokens conservateur.
function clubNamesMatch(left, right) {
  const a = normalizeClubName(left);
  const b = normalizeClubName(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const ignored = new Set(['the','football','club','team','de','del','da','do','fc','cf','sc','afc','ac','as']);
  const at = [...new Set(a.split(/\s+/).filter(x => x && !ignored.has(x)))];
  const bt = [...new Set(b.split(/\s+/).filter(x => x && !ignored.has(x)))];
  if (!at.length || !bt.length) return false;
  const common = at.filter(token => bt.includes(token));
  // Un seul token partagé ne suffit pas : cela confondrait des clubs d'une même ville.
  if (common.length < 2) return false;
  const similarity = common.length / Math.max(at.length, bt.length);
  return similarity >= 0.8;
}
function uniqueClubNameMatch(candidates, requested, getName = value => value) {
  const matches = (candidates || []).filter(item => clubNamesMatch(getName(item), requested));
  return matches.length === 1 ? matches[0] : null;
}

// Avis prédictifs de The Open Model (données CC BY 4.0). Source consultative :
// elle ne modifie JAMAIS les probabilités, marchés, seuils ou décisions du modèle.
// Schéma officiel vérifié : { updated, rows:[{date, home, away, p:{h,d,a}, pick, lockedOn}] }.
const externalPredictionCache = { expiresAt: 0, rows: [] };
function externalPredictionRows(payload, source = 'The Open Model') {
  const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.rows) ? payload.rows
    : Array.isArray(payload?.predictions) ? payload.predictions : Array.isArray(payload?.data) ? payload.data : [];
  return rows.map(row => {
    const home = row.home || row.home_team || row.homeTeam;
    const away = row.away || row.away_team || row.awayTeam;
    const kickoff = row.date || row.kickoff || row.kickoff_utc || row.fixture?.date;
    if (!home || !away || !kickoff || !Number.isFinite(new Date(kickoff).getTime())) return null;
    const probabilities = row.p || row.probabilities || {};
    const p = {
      home: Number(probabilities.h ?? row.p_home ?? row.pHome),
      draw: Number(probabilities.d ?? row.p_draw ?? row.pDraw),
      away: Number(probabilities.a ?? row.p_away ?? row.pAway)
    };
    let pick = String(row.pick || row.modelPick || '').toLowerCase();
    if (pick === '1') pick = 'home';
    if (pick === 'x') pick = 'draw';
    if (pick === '2') pick = 'away';
    if (!['home','draw','away'].includes(pick) && Object.values(p).every(Number.isFinite)) {
      pick = [['home',p.home],['draw',p.draw],['away',p.away]].sort((a,b)=>b[1]-a[1])[0][0];
    }
    // Les probabilités de The Open Model sont des fractions 0..1 ; les conserver telles quelles.
    const validProbabilities = Object.values(p).every(Number.isFinite)
      && Object.values(p).every(value => value >= 0 && value <= 1)
      && Math.abs(p.home + p.draw + p.away - 1) <= 0.03;
    return { source, home:String(home), away:String(away), kickoff:new Date(kickoff).toISOString(), pick,
      probabilities:validProbabilities ? p : null,
      league:row.league || null,
      written:row.lockedOn || row.pick_written_utc || row.written || null };
  }).filter(Boolean);
}
async function getExternalPredictionOpinions() {
  if (externalPredictionCache.expiresAt > Date.now()) return externalPredictionCache.rows;
  const endpoint = { source:'The Open Model', url:'https://theopenmodel.com/data/predictions.json' };
  try {
    const response = await fetch(endpoint.url, {
      headers:{Accept:'application/json','User-Agent':'DICTATEUR-PRONOS/1.0'},
      signal:AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    const rows = externalPredictionRows(payload, endpoint.source);
    const now = Date.now();
    const upcoming = rows.filter(row => {
      const kickoff = new Date(row.kickoff).getTime();
      return kickoff > now && kickoff < now + 10 * 24 * 60 * 60 * 1000;
    });
    console.info(`[Avis externes] ${endpoint.source}: ${rows.length} ligne(s) lues, ${upcoming.length} rencontre(s) futures dans les 10 jours ; fichier mis à jour le ${payload?.updated || 'date non indiquée'}.`);
    externalPredictionCache.rows = upcoming;
  } catch (error) {
    console.warn(`[Avis externes] ${endpoint.source} indisponible : ${error.message}. Le moteur continue sans cette source.`);
    externalPredictionCache.rows = [];
  }
  externalPredictionCache.expiresAt = Date.now() + 30 * 60 * 1000;
  return externalPredictionCache.rows;
}
function getExternalOpinionForFixture(rows, fixture) {
  const home = normalizeClubName(fixture.teams?.home?.name);
  const away = normalizeClubName(fixture.teams?.away?.name);
  const kickoff = new Date(fixture.fixture?.date).getTime();
  if (!home || !away || !Number.isFinite(kickoff)) return [];
  return (rows || []).filter(row => clubNamesMatch(row.home, fixture.teams?.home?.name) && clubNamesMatch(row.away, fixture.teams?.away?.name)
    && Math.abs(new Date(row.kickoff).getTime() - kickoff) <= 6 * 60 * 60 * 1000);
}

function clubSearchTerms(value) {
  const canonical = normalizeClubName(value);
  const group = CLUB_ALIAS_GROUPS.find(items => items.some(alias => baseNormalizeClubName(alias) === canonical));
  return [...new Set([String(value || '').trim(), ...(group || [])].filter(Boolean))];
}
function resolveTeamIdForRows(rows, teamName) {
  const wanted = normalizeClubName(teamName);
  if (!wanted) return null;
  for (const game of rows || []) {
    for (const side of [game.teams?.home, game.teams?.away]) {
      if (side?.id !== undefined && side?.id !== null && clubNamesMatch(side.name, teamName)) return side.id;
    }
  }
  return null;
}
function collectiveFixtureKey(row) {
  const home = normalizeClubName(row?.teams?.home?.name || '');
  const away = normalizeClubName(row?.teams?.away?.name || '');
  const day = doualaDateFor(row?.fixture?.date);
  return home && away && day ? `${home}|${away}|${day}` : null;
}
async function getCollectiveTodayFixtures({ includeGoalApi = false } = {}) {
  const providers = [];
  if (process.env.SPORTMONKS_API_TOKEN) providers.push(['Sportmonks', getSportmonksTodayFixtures]);
  if (includeGoalApi && goalApiKey()) providers.push(['GOAL API', getGoalApiTodayFixtures]);
  if (footballDataToken()) providers.push(['Football-Data.org', getFootballDataTodayFixtures]);
  if (process.env.OPENLIGADB_ENABLED === 'true') providers.push(['OpenLigaDB', getOpenLigaTodayFixtures]);
  if (process.env.SPORTSCORE_ENABLED === 'true') providers.push(['SportScore', getSportScoreTodayFixtures]);
  providers.push(['ESPN', getEspnTodayFootballFixtures]);
  providers.push(['TheSportsDB', getTheSportsDbTodayFixtures]);
  const results = await Promise.allSettled(providers.map(([, load]) => load()));
  const merged = new Map();
  // Index global des identifiants d'équipe : une équipe peut être trouvée par
  // Sportmonks ou Football-Data même si ces fournisseurs n'ont pas le même
  // match dans leur calendrier du jour que la source qui a fourni la rencontre.
  const teamSourceIndex = new Map();
  results.forEach((result, index) => {
    const [source] = providers[index];
    if (result.status !== 'fulfilled') {
      console.warn(`[Moteur] Source calendrier ${source} indisponible :`, result.reason?.message || result.reason);
      return;
    }
    const rows = Array.isArray(result.value) ? result.value : [];
    console.info(`[Moteur] ${source} : ${rows.length} rencontre(s) reçue(s).`);
    for (const row of rows) {
      const key = collectiveFixtureKey(row);
      const homeId = row.teams?.home?.id;
      const awayId = row.teams?.away?.id;
      for (const [name, id] of [[row.teams?.home?.name, homeId], [row.teams?.away?.name, awayId]]) {
        const normalizedName = normalizeClubName(name || '');
        if (!normalizedName || !id) continue;
        if (!teamSourceIndex.has(normalizedName)) teamSourceIndex.set(normalizedName, {});
        teamSourceIndex.get(normalizedName)[source] = id;
      }
      if (!key) continue;
      let existing = key ? merged.get(key) : null;
      // Si les noms diffèrent légèrement entre fournisseurs, chercher un seul
      // match candidat avec domicile/extérieur identiques et coup d'envoi proche.
      if (!existing) {
        const kickoff = new Date(row.fixture?.date).getTime();
        const fuzzyMatches = [...merged.values()].filter(candidate => {
          const candidateKickoff = new Date(candidate.fixture?.date).getTime();
          return Number.isFinite(kickoff) && Number.isFinite(candidateKickoff)
            && Math.abs(candidateKickoff - kickoff) <= 6 * 60 * 60 * 1000
            && clubNamesMatch(candidate.teams?.home?.name, row.teams?.home?.name)
            && clubNamesMatch(candidate.teams?.away?.name, row.teams?.away?.name);
        });
        if (fuzzyMatches.length === 1) existing = fuzzyMatches[0];
      }
      if (!existing) {
        merged.set(key || `${source}:${row.fixture?.id}`, { ...row, _sources: [source], _teamSourceIds: {
          home: homeId ? { [source]: homeId } : {}, away: awayId ? { [source]: awayId } : {}
        }});
      } else {
        if (!existing._sources.includes(source)) existing._sources.push(source);
        if (homeId) existing._teamSourceIds.home[source] = homeId;
        if (awayId) existing._teamSourceIds.away[source] = awayId;
        // Prefer Sportmonks as the canonical fixture ID when both providers identify the same event.
        if (source === 'Sportmonks' && !String(existing.fixture?.id || '').startsWith('sportmonks:')) {
          existing.fixture = row.fixture;
          existing.teams = row.teams;
          existing.league = row.league || existing.league;
        }
      }
    }
  });
  const fixtures = [...merged.values()];
  for (const fixture of fixtures) {
    for (const [side, name] of [['home', fixture.teams?.home?.name], ['away', fixture.teams?.away?.name]]) {
      const exactKey = normalizeClubName(name || '');
      let matchedIds = exactKey && teamSourceIndex.has(exactKey) ? teamSourceIndex.get(exactKey) : null;
      if (!matchedIds) {
        const candidates = [...teamSourceIndex.entries()].filter(([candidateName]) => clubNamesMatch(candidateName, name));
        // Une variante de nom n'est utilisée que si elle désigne une seule entrée.
        if (candidates.length === 1) matchedIds = candidates[0][1];
      }
      if (matchedIds) Object.assign(fixture._teamSourceIds[side], matchedIds);
    }
  }
  fixtures.sort((a,b) => new Date(a.fixture.date)-new Date(b.fixture.date));
  console.info(`[Moteur] Consensus calendrier : ${fixtures.length} rencontre(s) uniques issues de ${providers.length} source(s) ; index d'identifiants d'équipes multi-sources constitué.`);
  return fixtures;
}

async function getFootyStatsTeamForm(teamName) {
  if (!teamName) return null;
  const wanted = normalizeClubName(teamName);
  const searchTerms = clubSearchTerms(teamName).map(term => `%${term.replace(/[\\%_]/g, '')}%`);
  const searchClauses = searchTerms.map((_, index) => `(LOWER(home_name) LIKE LOWER($${index+1}) OR LOWER(away_name) LIKE LOWER($${index+1}))`);
  const result = await pool.query(`
    SELECT match_date,home_name,away_name,match_status,raw_data
    FROM consensus_footystats_matches
    WHERE match_date IS NOT NULL AND (${searchClauses.join(' OR ')})
    ORDER BY match_date DESC LIMIT 500
  `, searchTerms);
  const rows = [];
  for (const row of result.rows) {
    const home = normalizeClubName(row.home_name), away = normalizeClubName(row.away_name);
    if (!clubNamesMatch(row.home_name, teamName) && !clubNamesMatch(row.away_name, teamName)) continue;
    const raw = row.raw_data && typeof row.raw_data === 'object' ? row.raw_data : {};
    const rawHg = raw.homeGoalCount ?? raw.home_goals ?? raw.home_score ?? raw.homeScore ?? raw.home_team_score;
    const rawAg = raw.awayGoalCount ?? raw.away_goals ?? raw.away_score ?? raw.awayScore ?? raw.away_team_score;
    if (rawHg === null || rawHg === undefined || rawHg === '' || rawAg === null || rawAg === undefined || rawAg === '') continue;
    const hg = Number(rawHg), ag = Number(rawAg);
    if (!Number.isInteger(hg) || !Number.isInteger(ag) || hg < 0 || ag < 0) continue;
    const status = String(row.match_status || raw.status || raw.match_status || '').toLowerCase();
    const date = new Date(row.match_date);
    const finished = /finished|complete|full.?time|(^|[^a-z])ft([^a-z]|$)|ended/.test(status) || date.getTime() < Date.now() - 3*60*60*1000;
    if (!finished) continue;
    rows.push({
      fixture:{id:`footystats:${raw.id || raw.match_id || date.getTime()}`,date:date.toISOString(),status:{short:'FT'}},
      teams:{home:{id:row.home_name,name:row.home_name},away:{id:row.away_name,name:row.away_name}},
      goals:{home:hg,away:ag},league:{name:raw.league_name || raw.competition_name || 'FootyStats'},source:'FootyStats'
    });
  }
  const resolvedTeamId = resolveTeamIdForRows(rows, teamName);
  if (!resolvedTeamId) {
    console.info(`[FootyStats] Équipe ${teamName} non reconnue dans les résultats importés.`);
    return null;
  }
  const form = summarizeRecentForm(rows, resolvedTeamId);
  console.info(`[FootyStats] Historique importé ${teamName} : ${form.played}/5 résultat(s) terminés exploitables.`);
  return form.played > 0 ? { ...form, source:'FootyStats' } : null;
}

// OpenFootball (CC0) : jeux de données JSON publics, sans clé API.
// Import quotidien des résultats terminés dans PostgreSQL ; cette source
// enrichit l'historique du modèle mais ne sert jamais aux matchs en direct.
const OPENFOOTBALL_BASE = 'https://raw.githubusercontent.com/openfootball/football.json/master';
const OPENFOOTBALL_DEFAULT_LEAGUES = ['en.1','en.2','en.3','en.4','de.1','de.2','es.1','es.2','it.1','it.2','fr.1','fr.2','pt.1','nl.1','sco.1','be.1','at.1','gr.1','tr.1'];
let openFootballSyncPromise = null;
let openFootballLastSyncAt = 0;
const OPENFOOTBALL_SYNC_TTL_MS = 24 * 60 * 60 * 1000;
function openFootballSeasonKeys() {
  const current = currentFootballSeason();
  const fmt = year => `${year}-${String(year + 1).slice(-2)}`;
  return [fmt(current), fmt(current - 1)];
}
function openFootballLeagueCodes() {
  return String(process.env.OPENFOOTBALL_LEAGUES || OPENFOOTBALL_DEFAULT_LEAGUES.join(','))
    .split(',').map(x => x.trim().toLowerCase()).filter(x => /^[a-z0-9-]+\.\d+$/.test(x)).slice(0, 20);
}
function normalizeOpenFootballMatch(match, season, leagueCode, leagueName) {
  const home = String(match?.team1 || match?.home || '').trim();
  const away = String(match?.team2 || match?.away || '').trim();
  const date = match?.date;
  // Un simple tableau score:[0,0] peut être un placeholder de match à venir ;
  // seuls les champs de score final explicitement publiés sont acceptés.
  const score = match?.score?.ft || match?.score?.full_time;
  if (!home || !away || !date || !Array.isArray(score) || score.length < 2) return null;
  const hg = Number(score[0]), ag = Number(score[1]);
  const parsedDate = new Date(`${String(date).slice(0,10)}T12:00:00Z`);
  if (!Number.isInteger(hg) || !Number.isInteger(ag) || hg < 0 || ag < 0 || !Number.isFinite(parsedDate.getTime())) return null;
  const stable = `${season}:${leagueCode}:${String(date).slice(0,10)}:${normalizeClubName(home)}:${normalizeClubName(away)}`;
  return {
    match_id: stable, season_id: season, league_code: leagueCode,
    league_name: String(leagueName || leagueCode), match_date: parsedDate.toISOString(),
    home_name: home, away_name: away, home_goals: hg, away_goals: ag, raw_data: match
  };
}
async function fetchOpenFootballDataset(season, leagueCode) {
  const url = `${OPENFOOTBALL_BASE}/${season}/${leagueCode}.json`;
  const response = await fetch(url, { headers:{Accept:'application/json','User-Agent':'DICTATEUR-PRONOS/1.0'}, signal:AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`${leagueCode} ${season} : HTTP ${response.status}`);
  const payload = await response.json();
  if (!Array.isArray(payload?.matches)) throw new Error(`${leagueCode} ${season} : format JSON inattendu`);
  return (payload.matches || []).map(m => normalizeOpenFootballMatch(m, season, leagueCode, payload.name || leagueCode)).filter(Boolean);
}
async function syncOpenFootballData(force = false) {
  if (!force && openFootballLastSyncAt && Date.now() - openFootballLastSyncAt < OPENFOOTBALL_SYNC_TTL_MS) return { skipped:true };
  if (openFootballSyncPromise) return openFootballSyncPromise;
  openFootballSyncPromise = (async () => {
    const started = Date.now();
    const leagues = openFootballLeagueCodes();
    const seasons = openFootballSeasonKeys();
    const tasks = [];
    for (const season of seasons) for (const league of leagues) tasks.push({season,league});
    const outcomes = await Promise.allSettled(tasks.map(x => fetchOpenFootballDataset(x.season, x.league)));
    const records = [];
    const errors = [];
    let successfulFiles = 0;
    outcomes.forEach((result, index) => {
      if (result.status === 'fulfilled') { successfulFiles++; records.push(...result.value); }
      else errors.push(String(result.reason?.message || result.reason).slice(0,180));
    });
    // Les jeux de données sont importés par lots afin de limiter les écritures PostgreSQL.
    let imported = 0;
    for (let offset=0; offset<records.length; offset+=100) {
      const batch = records.slice(offset, offset+100);
      const values = [], params = [];
      for (const row of batch) {
        const n = params.length;
        values.push(`($${n+1},$${n+2},$${n+3},$${n+4},$${n+5},$${n+6},$${n+7},$${n+8},$${n+9},$${n+10}::jsonb)`);
        params.push(row.match_id,row.season_id,row.league_code,row.league_name,row.match_date,row.home_name,row.away_name,row.home_goals,row.away_goals,JSON.stringify(row.raw_data));
      }
      const result = await pool.query(`INSERT INTO consensus_openfootball_matches(match_id,season_id,league_code,league_name,match_date,home_name,away_name,home_goals,away_goals,raw_data) VALUES ${values.join(',')} ON CONFLICT(match_id) DO UPDATE SET league_name=EXCLUDED.league_name,match_date=EXCLUDED.match_date,home_goals=EXCLUDED.home_goals,away_goals=EXCLUDED.away_goals,raw_data=EXCLUDED.raw_data,imported_at=NOW()`,params);
      imported += result.rowCount || 0;
    }
    const ok = successfulFiles > 0;
    const message = ok
      ? `${successfulFiles}/${tasks.length} fichiers lus ; ${records.length} résultats terminés disponibles (${imported} lignes insérées ou actualisées).${errors.length ? ` ${errors.length} fichier(s) indisponible(s).` : ''}`
      : `Aucun fichier OpenFootball n'a pu être lu. ${errors.slice(0,3).join(' | ')}`;
    await pool.query(`UPDATE consensus_sources SET last_checked_at=NOW(),last_status=$1,last_message=$2,status=$3,enabled=TRUE,updated_at=NOW() WHERE id='openfootball'`,[ok?'connected':'error',message,ok?'connected':'error']).catch(()=>{});
    await pool.query(`INSERT INTO consensus_source_checks(source_id,ok,response_count,message) VALUES('openfootball',$1,$2,$3)`,[ok,records.length,message]).catch(()=>{});
    if (ok) openFootballLastSyncAt = Date.now();
    console.info(`[OpenFootball] ${message} Durée ${Date.now()-started} ms.`);
    return {ok,successfulFiles,totalFiles:tasks.length,records:records.length,imported,message};
  })().finally(() => { openFootballSyncPromise = null; });
  return openFootballSyncPromise;
}
async function getOpenFootballTeamForm(teamName) {
  if (!teamName) return null;
  try { await syncOpenFootballData(); }
  catch (error) { console.warn('[OpenFootball] Synchronisation historique impossible :',error.message || error); }
  const wanted = normalizeClubName(teamName);
  const searchTerms = clubSearchTerms(teamName).map(term => `%${term.replace(/[\\%_]/g,'')}%`);
  const searchClauses = searchTerms.map((_, index) => `(LOWER(home_name) LIKE LOWER($${index+1}) OR LOWER(away_name) LIKE LOWER($${index+1}))`);
  const result = await pool.query(`
    SELECT match_id,match_date,home_name,away_name,home_goals,away_goals,league_name
    FROM consensus_openfootball_matches
    WHERE ${searchClauses.join(' OR ')}
    ORDER BY match_date DESC LIMIT 500
  `,searchTerms);
  const rows = result.rows.filter(row => clubNamesMatch(row.home_name, teamName) || clubNamesMatch(row.away_name, teamName)).map(row => ({
    fixture:{id:`openfootball:${row.match_id}`,date:new Date(row.match_date).toISOString(),status:{short:'FT'}},
    teams:{home:{id:row.home_name,name:row.home_name},away:{id:row.away_name,name:row.away_name}},
    goals:{home:Number(row.home_goals),away:Number(row.away_goals)},
    league:{name:row.league_name || 'OpenFootball'},source:'OpenFootball'
  }));
  const resolvedTeamId = resolveTeamIdForRows(rows, teamName);
  if (!resolvedTeamId) return null;
  const form = summarizeRecentForm(rows,resolvedTeamId);
  console.info(`[OpenFootball] Historique ${teamName} : ${form.played}/5 résultat(s) terminés exploitables.`);
  return form.played ? {...form,source:'OpenFootball'} : null;
}

async function getRecentTeamForm(teamId, teamName, sourceIds = {}) {
  if (!teamId && !teamName) return null;
  const attempts = [];
  let goalId = sourceIds['GOAL API'] || (String(teamId || '').startsWith('goal-api-team:') ? teamId : null);
  let fdId = sourceIds['Football-Data.org'] || (String(teamId || '').startsWith('football-data-team:') ? teamId : null);
  let smId = sourceIds.Sportmonks || (String(teamId || '').startsWith('sportmonks-team:') ? teamId : null);
  // ESPN et les autres calendriers n'exposent pas toujours l'ID Sportmonks :
  // résoudre le club par nom avant de lancer les collecteurs historiques.
  if (!smId && process.env.SPORTMONKS_API_TOKEN && teamName) {
    try {
      const resolved = await resolveSportmonksTeamId(teamName);
      if (resolved) smId = `sportmonks-team:${resolved}`;
    } catch (error) {
      console.warn(`[Sportmonks] Résolution de l'équipe ${teamName} impossible :`, error.message || error);
    }
  }
  // Une rencontre issue d'ESPN ou d'un autre calendrier peut ne pas porter
  // l'identifiant Football-Data. On résout alors le club dans le répertoire
  // officiel mis en cache, sans parcourir les compétitions une par une.
  if (!fdId && footballDataToken() && teamName) {
    try { fdId = await getFootballDataTeamIdByName(teamName); }
    catch (error) { console.warn(`[Football-Data.org] Résolution de l'équipe ${teamName} impossible :`, error.message || error); }
  }
  const bounded = (label, task, timeoutMs = 18000) => Promise.race([
    Promise.resolve().then(task),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} : délai maximal de ${Math.round(timeoutMs/1000)} s dépassé`)), timeoutMs))
  ]);
  if (goalId) attempts.push(bounded('GOAL API', () => getGoalApiTeamForm(goalId)));
  if (fdId) attempts.push(bounded('Football-Data.org', () => getFootballDataTeamForm(fdId)));
  if (smId) attempts.push(bounded('Sportmonks', () => getSportmonksTeamForm(smId, teamName)));
  if (process.env.OPENLIGADB_ENABLED === 'true') attempts.push(bounded('OpenLigaDB', () => getOpenLigaTeamForm(teamName)));
  attempts.push(bounded('OpenFootball', () => getOpenFootballTeamForm(teamName), 30000));
  if (process.env.SPORTSCORE_ENABLED === 'true') attempts.push(bounded('SportScore', () => getSportScoreTeamForm(teamName)));
  if (Date.now() >= theSportsDbPausedUntil) attempts.push(bounded('TheSportsDB', () => getTheSportsDbTeamForm(teamName), 20000));
  attempts.push(bounded('FootyStats', () => getFootyStatsTeamForm(teamName), 15000));
  const settled = await Promise.allSettled(attempts);
  const forms = settled.filter(x => x.status === 'fulfilled' && x.value && Array.isArray(x.value._games) && x.value._games.length).map(x => x.value);
  for (const failure of settled.filter(x => x.status === 'rejected')) {
    console.warn(`Source statistique indisponible pour ${teamName || teamId}:`, failure.reason?.message || failure.reason);
  }
  if (!forms.length) {
    console.warn(`[Moteur] Aucun historique exploitable pour ${teamName || teamId} après consultation des sources.`);
    return null;
  }

  // Fusionner les historiques partiels : les identifiants propres à chaque API sont
  // remplacés par un identifiant canonique fondé sur le nom exact de l'équipe.
  const normalizeTeam = normalizeClubName;
  const wanted = normalizeTeam(teamName);
  const knownTeamIds = new Set([teamId, ...Object.values(sourceIds || {})].filter(Boolean).map(String));
  const candidates = [];
  for (const form of forms) {
    for (const game of form._games) {
      const homeName = game.teams?.home?.name;
      const awayName = game.teams?.away?.name;
      const homeNorm = normalizeTeam(homeName), awayNorm = normalizeTeam(awayName);
      const homeIsTarget = clubNamesMatch(homeName, teamName) || knownTeamIds.has(String(game.teams?.home?.id));
      const awayIsTarget = clubNamesMatch(awayName, teamName) || knownTeamIds.has(String(game.teams?.away?.id));
      if (!homeIsTarget && !awayIsTarget) continue;
      const date = new Date(game.fixture.date);
      if (!Number.isFinite(date.getTime())) continue;
      candidates.push({
        ...game,
        fixture: { ...game.fixture, date: date.toISOString() },
        teams: {
          home: { ...game.teams.home, id: homeIsTarget ? '__target_team__' : homeNorm },
          away: { ...game.teams.away, id: awayIsTarget ? '__target_team__' : awayNorm }
        },
        _provider: form.source
      });
    }
  }
  // Regrouper les copies du même match (équipes canoniques, coup d'envoi à ±6 h).
  // Certains fournisseurs inversent exceptionnellement domicile/extérieur : on
  // reconnaît aussi cette permutation et on remet le score dans le sens du premier relevé.
  candidates.sort((a,b) => new Date(b.fixture.date) - new Date(a.fixture.date));
  const merged = [];
  for (const game of candidates) {
    const keyHome = normalizeTeam(game.teams.home.name), keyAway = normalizeTeam(game.teams.away.name);
    const time = new Date(game.fixture.date).getTime();
    const existing = merged.find(item => {
      const sameOrder = clubNamesMatch(item.teams.home.name, game.teams.home.name) && clubNamesMatch(item.teams.away.name, game.teams.away.name);
      const reverseOrder = clubNamesMatch(item.teams.home.name, game.teams.away.name) && clubNamesMatch(item.teams.away.name, game.teams.home.name);
      return (sameOrder || reverseOrder) && Math.abs(new Date(item.fixture.date).getTime() - time) <= 6 * 60 * 60 * 1000;
    });
    if (!existing) {
      merged.push({ ...game, _observations: [{ provider: game._provider, home: Number(game.goals.home), away: Number(game.goals.away) }] });
      continue;
    }
    const reversed = clubNamesMatch(existing.teams.home.name, game.teams.away.name) && clubNamesMatch(existing.teams.away.name, game.teams.home.name);
    existing._observations.push({
      provider: game._provider,
      home: Number(reversed ? game.goals.away : game.goals.home),
      away: Number(reversed ? game.goals.home : game.goals.away)
    });
  }
  // Un désaccord isolé ne doit pas annuler deux confirmations concordantes.
  // En revanche, une égalité sans majorité indépendante reste écartée.
  const verifiedRows = [];
  let conflicted = 0;
  for (const item of merged) {
    const scoreGroups = new Map();
    for (const observation of item._observations) {
      const key = `${observation.home}-${observation.away}`;
      if (!scoreGroups.has(key)) scoreGroups.set(key, { home: observation.home, away: observation.away, providers: new Set() });
      scoreGroups.get(key).providers.add(observation.provider);
    }
    const ranked = [...scoreGroups.values()].sort((a,b) => b.providers.size - a.providers.size);
    if (ranked.length > 1) conflicted++;
    if (ranked.length > 1 && (ranked[0].providers.size < 2 || ranked[0].providers.size === ranked[1].providers.size)) continue;
    const winner = ranked[0];
    verifiedRows.push({
      ...item,
      goals: { ...item.goals, home: winner.home, away: winner.away },
      _providers: [...winner.providers]
    });
  }
  const latestFiveRows = verifiedRows.slice(0, 5);
  const contributingProviders = [...new Set(latestFiveRows.flatMap(x => x._providers || []).filter(Boolean))];
  const verified = verifiedRows.map(({_provider,_providers,_observations,...game}) => game);
  const combined = summarizeRecentForm(verified, '__target_team__');
  console.info(`[Moteur] Historique fusionné ${teamName}: ${combined.played}/5 matchs récents distincts et vérifiés ; ${contributingProviders.length} source(s) ont contribué aux cinq matchs retenus, ${conflicted} conflit(s) écarté(s).`);
  if (combined.played < 5) {
    console.warn(`[Moteur] ${teamName} écartée : seulement ${combined.played}/5 matchs distincts vérifiables après fusion multi-source.`);
    return null;
  }

  // Indice descriptif de diversité/fiabilité des sources ayant confirmé les résultats retenus.
  const weights = { 'Sportmonks': 1.25, 'GOAL API': 1.15, 'Football-Data.org': 1.15, 'FootyStats': 1.10, 'OpenLigaDB': 1.0, 'OpenFootball': 0.95, 'SportScore': 0.85, 'TheSportsDB': 0.70 };
  const sourcesCompared = contributingProviders;
  const sourceCount = sourcesCompared.length;
  const sourceLabel = sourceCount >= 2 ? 'Consensus multi-sources' : (sourcesCompared[0] || 'Source unique');
  const weightedSourceScore = sourcesCompared.reduce((sum, name) => sum + (weights[name] || 0.5), 0);
  const sourceConfidence = Math.min(1, weightedSourceScore / 2.5);
  const result = { ...combined, source: sourceLabel, sourcesCompared, sourceCount, sourceConfidence };
  result.comparisonNote = sourceCount >= 2
    ? `${sourceCount} sources ont contribué aux cinq résultats retenus ; historiques dédoublonnés ; ${conflicted} désaccord(s) de score détecté(s), arbitrés par consensus majoritaire ou écartés sans majorité.`
    : `Historique fourni par une seule source (${sourceLabel}) ; aucune validation croisée indépendante ; ${conflicted} désaccord(s) de score détecté(s).`;
  result.sourceDisagreement = conflicted > 0;
  result._games = undefined;
  return result;
}

function poissonDistribution(lambda, maxGoals = 12) {
  const values = [Math.exp(-lambda)];
  for (let k = 1; k <= maxGoals; k++) values[k] = values[k - 1] * lambda / k;
  const sum = values.reduce((a, b) => a + b, 0);
  return values.map(v => v / sum);
}
function buildIndependentModel(homeForm, awayForm) {
  if (!homeForm || !awayForm || homeForm.played < 5 || awayForm.played < 5) return null;
  const safe = n => Number.isFinite(Number(n)) ? Number(n) : null;
  const hFor = safe(homeForm.avgFor), hAgainst = safe(homeForm.avgAgainst);
  const aFor = safe(awayForm.avgFor), aAgainst = safe(awayForm.avgAgainst);
  if ([hFor,hAgainst,aFor,aAgainst].some(v => v === null)) return null;
  // Régression prudente vers une moyenne générale de 1,35 but par équipe :
  // les cinq derniers matchs ne doivent pas, seuls, produire des probabilités extrêmes.
  const baseline = 1.35;
  const shrink = n => n / (n + 5);
  const hWeight = shrink(homeForm.played), aWeight = shrink(awayForm.played);
  const hForAdj = baseline + (hFor - baseline) * hWeight;
  const hAgainstAdj = baseline + (hAgainst - baseline) * hWeight;
  const aForAdj = baseline + (aFor - baseline) * aWeight;
  const aAgainstAdj = baseline + (aAgainst - baseline) * aWeight;
  // Petit avantage domicile, appliqué aux moyennes ajustées et non aux cotes.
  const lambdaHome = Math.max(0.25, Math.min(3.8, ((hForAdj + aAgainstAdj) / 2) * 1.06));
  const lambdaAway = Math.max(0.25, Math.min(3.8, ((aForAdj + hAgainstAdj) / 2) * 0.94));
  const hp = poissonDistribution(lambdaHome), ap = poissonDistribution(lambdaAway);
  let home = 0, draw = 0, away = 0, bttsYes = 0;
  const total = Array(25).fill(0);
  for (let h = 0; h < hp.length; h++) {
    for (let a = 0; a < ap.length; a++) {
      const p = hp[h] * ap[a];
      if (h > a) home += p; else if (h === a) draw += p; else away += p;
      if (h > 0 && a > 0) bttsYes += p;
      total[h + a] += p;
    }
  }
  const over = threshold => total.reduce((sum, p, goals) => sum + (goals > threshold ? p : 0), 0);
  return {
    expectedGoalsHome: lambdaHome, expectedGoalsAway: lambdaAway,
    probabilities: {
      '1': home * 100, 'N': draw * 100, '2': away * 100,
      '1X': (home + draw) * 100, 'X2': (draw + away) * 100, '12': (home + away) * 100,
      'OVER_0_5': over(0) * 100, 'UNDER_0_5': (1-over(0)) * 100,
      'OVER_1_5': over(1) * 100, 'UNDER_1_5': (1-over(1)) * 100,
      'OVER_2_5': over(2) * 100, 'UNDER_2_5': (1-over(2)) * 100,
      'OVER_3_5': over(3) * 100, 'UNDER_3_5': (1-over(3)) * 100,
      'OVER_4_5': over(4) * 100, 'UNDER_4_5': (1-over(4)) * 100,
      'BTTS_YES': bttsYes * 100, 'BTTS_NO': (1-bttsYes) * 100
    }
  };
}
function buildMarketCandidates(homeForm, awayForm, homeName, awayName) {
  const model = buildIndependentModel(homeForm, awayForm);
  if (!model) return [];
  const labels = {
    '1': `Victoire ${homeName}`, 'N': 'Match nul', '2': `Victoire ${awayName}`,
    '1X': 'Double chance 1X', 'X2': 'Double chance X2', '12': 'Double chance 12 (pas de nul)',
    'BTTS_YES': 'Les deux équipes marquent — Oui', 'BTTS_NO': 'Les deux équipes marquent — Non'
  };
  const markets = [];
  const add = (market, label) => {
    const probability = model.probabilities[market];
    if (!Number.isFinite(probability)) return;
    markets.push({
      market, label: label || `${market.startsWith('OVER_') ? 'Plus de' : 'Moins de'} ${market.slice(-3).replace('_','.') } buts`,
      probability: Number(probability.toFixed(2)), ownProbability: Number(probability.toFixed(2)),
      source: 'Modèle indépendant DICTATEUR PRONOS',
      explanation: 'Estimation indépendante issue des moyennes de buts marqués et encaissés sur les derniers matchs, via un modèle statistique de Poisson.'
    });
  };
  ['1','N','2','1X','X2','12'].forEach(m => add(m, labels[m]));
  [0.5,1.5,2.5,3.5,4.5].forEach(line => {
    const key = String(line).replace('.','_');
    add(`OVER_${key}`, `Plus de ${line} buts`);
    add(`UNDER_${key}`, `Moins de ${line} buts`);
  });
  add('BTTS_YES', labels.BTTS_YES);
  add('BTTS_NO', labels.BTTS_NO);
  return markets;
}
// The Odds API : recherche des événements gratuite, puis récupération des cotes
// chez plusieurs bookmakers. Le budget mensuel est plafonné à 450 crédits
// (marge de sécurité sur l'offre gratuite de 500 crédits).
const THE_ODDS_API_MONTHLY_BUDGET = 450;
const THE_ODDS_API_REGION = process.env.THE_ODDS_API_REGION || 'eu';
let oddsApiSportsCache = { expiresAt: 0, data: [] };
const oddsApiEventsCache = new Map();
const oddsApiEventOddsCache = new Map();
// Un seul appel de cotes par championnat et fenêtre de cache, au lieu d'un appel par match.
const oddsApiSportOddsCache = new Map();
// Mémorise le mois déjà bloqué pour ne pas interroger PostgreSQL à chaque match
// lorsque le plafond mensuel est atteint. Le blocage se lève automatiquement au mois suivant.
let oddsApiBudgetBlockedMonth = null;
let oddsApiBudgetWarningMonth = null;

function oddsApiMonthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}`;
}
async function reserveOddsApiCredits(estimatedCredits = 3) {
  const month = oddsApiMonthKey();
  if (oddsApiBudgetBlockedMonth === month) return false;
  await pool.query(`INSERT INTO odds_api_monthly_budget(month_key,credits_reserved) VALUES($1,0) ON CONFLICT(month_key) DO NOTHING`, [month]);
  const r = await pool.query(`UPDATE odds_api_monthly_budget SET credits_reserved=credits_reserved+$2,updated_at=NOW() WHERE month_key=$1 AND credits_reserved+$2 <= $3 RETURNING credits_reserved`, [month, estimatedCredits, THE_ODDS_API_MONTHLY_BUDGET]);
  if (!r.rowCount) {
    oddsApiBudgetBlockedMonth = month;
    if (oddsApiBudgetWarningMonth !== month) {
      oddsApiBudgetWarningMonth = month;
      console.warn(`[The Odds API] Plafond mensuel de ${THE_ODDS_API_MONTHLY_BUDGET} crédits atteint : appels suspendus jusqu'au mois suivant.`);
    }
  }
  return r.rowCount > 0;
}
async function reconcileOddsApiCredits(estimatedCredits = 3, actualCredits = null) {
  if (!Number.isFinite(Number(actualCredits)) || Number(actualCredits) < 0) return;
  const month = oddsApiMonthKey();
  const actual = Math.min(estimatedCredits, Math.max(0, Math.ceil(Number(actualCredits))));
  await pool.query(`UPDATE odds_api_monthly_budget SET credits_reserved=GREATEST(0,credits_reserved-$2+$3),updated_at=NOW() WHERE month_key=$1`, [month, estimatedCredits, actual]);
}
async function releaseOddsApiCredits(estimatedCredits = 3) {
  const month = oddsApiMonthKey();
  await pool.query(`UPDATE odds_api_monthly_budget SET credits_reserved=GREATEST(0,credits_reserved-$2),updated_at=NOW() WHERE month_key=$1`, [month, estimatedCredits]);
}
async function oddsApiRequest(pathname, { reserveCredits = 0 } = {}) {
  const key = process.env.THE_ODDS_API_KEY;
  if (!key) throw new Error('THE_ODDS_API_KEY manquante');
  let reserved = false;
  if (reserveCredits > 0) {
    if (oddsApiBudgetBlockedMonth === oddsApiMonthKey()) throw new Error('Plafond mensuel The Odds API atteint ; appels suspendus jusqu’au mois suivant.');
    reserved = await reserveOddsApiCredits(reserveCredits);
    if (!reserved) throw new Error('Plafond mensuel The Odds API atteint ; appels suspendus jusqu’au mois suivant.');
  }
  try {
    const response = await fetch(`https://api.the-odds-api.com/v4${pathname}`, {
      headers: { 'x-api-key': key, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(12000)
    });
    const actual = Number(response.headers.get('x-requests-last'));
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      if (reserved) {
        if (Number.isFinite(actual)) await reconcileOddsApiCredits(reserveCredits, actual);
        else await releaseOddsApiCredits(reserveCredits);
      }
      throw new Error(`The Odds API HTTP ${response.status}${detail ? ` : ${detail.slice(0,160)}` : ''}`);
    }
    if (reserved) {
      if (Number.isFinite(actual)) await reconcileOddsApiCredits(reserveCredits, actual);
      else await reconcileOddsApiCredits(reserveCredits, reserveCredits);
    }
    return await response.json();
  } catch (error) {
    if (reserved && !String(error.message || '').startsWith('The Odds API HTTP')) {
      await releaseOddsApiCredits(reserveCredits).catch(() => {});
    }
    throw error;
  }
}
async function getOddsApiSports() {
  if (oddsApiSportsCache.expiresAt > Date.now()) return oddsApiSportsCache.data;
  const data = await oddsApiRequest('/sports');
  oddsApiSportsCache = { data: Array.isArray(data) ? data : [], expiresAt: Date.now() + 24*60*60*1000 };
  return oddsApiSportsCache.data;
}
function oddsLeagueHints(name) {
  const n = normalizeOddsText(name);
  // L'AFC Champions League Elite n'est pas listée dans le catalogue officiel
  // The Odds API consulté : ne surtout pas la faire correspondre à l'UEFA UCL.
  if (/\bafc\b|asian champions league|champions league elite|afc champions league/.test(n)) return null;
  const hints = [
    [/premier league/, 'soccer_epl'], [/\bchampionship\b/, 'soccer_efl_champ'], [/ligue 1/, 'soccer_france_ligue_one'], [/ligue 2/, 'soccer_france_ligue_two'],
    [/la liga 2|segunda division/, 'soccer_spain_segunda_division'], [/la liga|primera division/, 'soccer_spain_la_liga'],
    [/2 bundesliga|bundesliga 2|zweite bundesliga/, 'soccer_germany_bundesliga2'], [/^bundesliga$|bundesliga germany/, 'soccer_germany_bundesliga'],
    [/serie b|serie b italy/, 'soccer_italy_serie_b'], [/serie a|serie a italy/, 'soccer_italy_serie_a'], [/eredivisie/, 'soccer_netherlands_eredivisie'],
    [/primeira liga|liga portugal/, 'soccer_portugal_primeira_liga'],
    [/uefa champions league|champions league europe|ligue des champions/, 'soccer_uefa_champs_league'],
    [/europa league|ligue europa/, 'soccer_uefa_europa_league'], [/conference league/, 'soccer_uefa_europa_conference_league'],
    [/major league soccer|\bmls\b/, 'soccer_usa_mls'], [/brasileirao|brazil serie a/, 'soccer_brazil_campeonato'],
    [/a league/, 'soccer_australia_aleague'], [/j league/, 'soccer_japan_j_league'], [/saudi pro league/, 'soccer_saudi_arabia_pro_league'],
    [/belgian pro league|first division a|jupiler pro league/, 'soccer_belgium_first_div'], [/super lig/, 'soccer_turkey_super_league'],
    [/scottish premiership|premiership scotland/, 'soccer_spl'], [/egyptian premier league/, 'soccer_egyptian_premier_league'],
    [/africa cup of nations|coupe d afrique des nations|\bcan\b/, 'soccer_africa_cup_of_nations']
  ];
  return hints.find(([re]) => re.test(n))?.[1] || null;
}
async function getOddsApiSportKey(leagueName) {
  const sports = await getOddsApiSports();
  const hint = oddsLeagueHints(leagueName);
  if (hint && sports.some(x => x.key === hint && x.active)) return hint;
  const target = normalizeOddsText(leagueName);
  const candidates = sports.filter(x => x.active && String(x.key||'').startsWith('soccer_'));
  const exact = candidates.find(x => normalizeOddsText(x.title) === target);
  if (exact) return exact.key;
  const match = candidates.find(x => {
    const title = normalizeOddsText(x.title);
    return title && (title.includes(target) || target.includes(title));
  });
  return match?.key || null;
}
function comparableTeamName(value) {
  return normalizeClubName(value);
}
function teamNamesMatch(a,b) {
  const x = comparableTeamName(a), y = comparableTeamName(b);
  // Correspondance exacte après normalisation et alias explicites uniquement.
  // Pas de sous-chaîne approximative : elle peut confondre deux clubs distincts.
  return !!x && !!y && x === y;
}
async function getOddsApiRowsForFixture(fixture) {
  if (!process.env.THE_ODDS_API_KEY) return [];
  if (oddsApiBudgetBlockedMonth === oddsApiMonthKey()) return [];
  const leagueName = fixture.league?.name || '';
  const sportKey = await getOddsApiSportKey(leagueName);
  if (!sportKey) {
    console.info(`[The Odds API] Aucun sport actif correspondant au championnat « ${leagueName} » (${fixture.teams?.home?.name || '?'} - ${fixture.teams?.away?.name || '?'}). Aucun autre championnat ne sera interrogé par approximation.`);
    return [];
  }
  let cached = oddsApiSportOddsCache.get(sportKey);
  if (!cached || cached.expiresAt <= Date.now()) {
    const qs = new URLSearchParams({ regions: THE_ODDS_API_REGION, markets: 'h2h,totals,btts', oddsFormat: 'decimal', dateFormat: 'iso' });
    // Endpoint championnat : récupère les rencontres et leurs cotes en une seule
    // requête facturée, plutôt qu'une requête supplémentaire par rencontre.
    const data = await oddsApiRequest(`/sports/${encodeURIComponent(sportKey)}/odds?${qs}`, { reserveCredits: 3 });
    const events = Array.isArray(data) ? data : [];
    cached = { data: events, expiresAt: Date.now() + 20 * 60 * 1000 };
    oddsApiSportOddsCache.set(sportKey, cached);
    console.info(`[The Odds API] ${sportKey}: ${events.length} événement(s) et cotes récupérés en une requête groupée.`);
  }
  const kickoff = new Date(fixture.fixture.date).getTime();
  const event = cached.data.find(e => teamNamesMatch(e.home_team, fixture.teams.home.name) && teamNamesMatch(e.away_team, fixture.teams.away.name) && Math.abs(new Date(e.commence_time).getTime()-kickoff) <= 18*60*60*1000);
  if (!event) {
    console.info(`[The Odds API] Aucun événement correspondant à ${fixture.teams.home.name} - ${fixture.teams.away.name} (${leagueName}); ${cached.data.length} événement(s) disponibles dans ${sportKey}.`);
    return [];
  }
  if (!Array.isArray(event.bookmakers) || !event.bookmakers.length) {
    console.info(`[The Odds API] Événement ${event.id} trouvé, mais aucune liste de bookmakers exploitable.`);
    return [];
  }
  console.info(`[The Odds API] ${fixture.teams.home.name} - ${fixture.teams.away.name}: ${event.bookmakers.length} bookmaker(s) reçu(s) depuis le cache groupé.`);
  const bookmakers = event.bookmakers.map(book => ({
    name: book.title || book.key || 'Bookmaker',
    bets: (book.markets || []).map(market => ({
      name: market.key === 'h2h' ? 'Match Winner' : market.key === 'totals' ? 'Over/Under Goals' : market.key === 'btts' ? 'Both Teams to Score' : market.key,
      values: (market.outcomes || []).map(outcome => {
        let value = outcome.name;
        if (market.key === 'h2h') {
          if (normalizeClubName(outcome.name) === normalizeClubName(event.home_team)) value = 'Home';
          else if (normalizeClubName(outcome.name) === normalizeClubName(event.away_team)) value = 'Away';
          else if (normalizeOddsText(outcome.name) === 'draw') value = 'Draw';
        } else if (market.key === 'totals') {
          value = `${outcome.name} ${outcome.point ?? ''}`.trim();
        }
        return { value, odd: outcome.price };
      })
    }))
  }));
  return [{ bookmakers, source: 'The Odds API' }];
}

// 5DollarFootballAPI : fournisseur complémentaire de cotes Bet365.
// Offre Free : top-5 championnats, 60 requêtes/heure et plafond de 20/minute.
// Les réponses sont mises en cache et les appels sérialisés pour respecter les deux limites.
const FIVE_DOLLAR_API_BASE = 'https://api.5dollarfootballapi.com/v1';
const fiveDollarFixtureCache = new Map();
const fiveDollarOddsCache = new Map();
let fiveDollarRequestQueue = Promise.resolve();
let fiveDollarLastRequestAt = 0;
let fiveDollarPausedUntil = 0;
let fiveDollarPauseReason = '';
let fiveDollarAttributionWarningLogged = false;
const FIVE_DOLLAR_MIN_GAP_MS = 3100;

function fiveDollarRetryDelayMs(response) {
  const raw = response?.headers?.get?.('retry-after');
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(60 * 60 * 1000, seconds * 1000);
    const date = Date.parse(raw);
    if (Number.isFinite(date) && date > Date.now()) return Math.min(60 * 60 * 1000, date - Date.now());
  }
  return 60 * 1000;
}
async function fiveDollarApiGet(pathname) {
  const key = String(process.env.FIVEDOLLAR_API_KEY || '').trim();
  if (!key) return null;
  const run = async () => {
    if (Date.now() < fiveDollarPausedUntil) {
      throw new Error(`5DollarFootballAPI temporairement suspendue (${fiveDollarPauseReason || 'limite de requêtes'} ; reprise dans ${Math.ceil((fiveDollarPausedUntil-Date.now())/1000)} s).`);
    }
    const delay = Math.max(0, FIVE_DOLLAR_MIN_GAP_MS - (Date.now() - fiveDollarLastRequestAt));
    if (delay) await wait(delay);
    if (Date.now() < fiveDollarPausedUntil) {
      throw new Error(`5DollarFootballAPI temporairement suspendue ; reprise dans ${Math.ceil((fiveDollarPausedUntil-Date.now())/1000)} s.`);
    }
    fiveDollarLastRequestAt = Date.now();
    const response = await fetch(`${FIVE_DOLLAR_API_BASE}${pathname}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000)
    });
    if (response.status === 429) {
      fiveDollarPausedUntil = Date.now() + fiveDollarRetryDelayMs(response);
      fiveDollarPauseReason = 'HTTP 429 / Retry-After';
      console.warn(`[5DollarFootballAPI] HTTP 429 : appels suspendus jusqu'à ${new Date(fiveDollarPausedUntil).toISOString()}.`);
      throw new Error('HTTP 429 : quota 5DollarFootballAPI atteint ; suspension temporaire activée.');
    }
    const remaining = Number(response.headers.get('x-ratelimit-remaining'));
    if (Number.isFinite(remaining) && remaining <= 0) {
      const resetRaw = response.headers.get('x-ratelimit-reset');
      const resetDate = resetRaw ? Date.parse(resetRaw) : NaN;
      const resetSeconds = Number(resetRaw);
      const resetDelay = Number.isFinite(resetDate) && resetDate > Date.now()
        ? resetDate - Date.now()
        : (Number.isFinite(resetSeconds) && resetSeconds > 0 ? resetSeconds * 1000 : 60 * 60 * 1000);
      fiveDollarPausedUntil = Date.now() + Math.min(60 * 60 * 1000, resetDelay);
      fiveDollarPauseReason = 'quota restant nul';
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status}${detail ? ` : ${detail.slice(0,180)}` : ''}`);
    }
    const payload = await response.json();
    if (payload?.success === 0) throw new Error(payload?.error?.message || payload?.error?.code || 'réponse API en échec');
    return payload?.data ?? null;
  };
  const task = fiveDollarRequestQueue.then(run, run);
  fiveDollarRequestQueue = task.then(() => undefined, () => undefined);
  return task;
}
function fiveDollarLocalDayWindow(kickoffValue) {
  const day = doualaDateFor(kickoffValue);
  if (!day) return null;
  // Africa/Douala est UTC+1 : la fenêtre du jour local est exactement 24 h UTC.
  const start = Date.parse(`${day}T00:00:00+01:00`);
  return { day, start: Math.floor(start / 1000), end: Math.floor((start + 24 * 60 * 60 * 1000) / 1000) };
}
async function getFiveDollarFixtureForMatch(fixture) {
  const window = fiveDollarLocalDayWindow(fixture?.fixture?.date);
  if (!window) return null;
  let cached = fiveDollarFixtureCache.get(window.day);
  if (!cached || cached.expiresAt <= Date.now()) {
    const qs = new URLSearchParams({
      start_time: String(window.start), end_time: String(window.end),
      status: 'scheduled', per_page: '100', lang: 'en'
    });
    const data = await fiveDollarApiGet(`/fixtures?${qs}`);
    const rows = Array.isArray(data) ? data : [];
    cached = { data: rows, expiresAt: Date.now() + 15 * 60 * 1000 };
    fiveDollarFixtureCache.set(window.day, cached);
    console.info(`[5DollarFootballAPI] Calendrier ${window.day} : ${rows.length} rencontre(s) accessibles avec le forfait configuré.`);
  }
  const home = fixture?.teams?.home?.name || '';
  const away = fixture?.teams?.away?.name || '';
  const kickoff = new Date(fixture.fixture.date).getTime();
  const matches = cached.data.filter(row => {
    const rowHome = row?.teams?.home?.name;
    const rowAway = row?.teams?.away?.name;
    const rowKickoff = new Date(row?.kickoff_utc || '').getTime();
    return row?.id && teamNamesMatch(rowHome, home) && teamNamesMatch(rowAway, away) &&
      Number.isFinite(rowKickoff) && Math.abs(rowKickoff - kickoff) <= 6 * 60 * 60 * 1000;
  });
  if (!matches.length) {
    console.info(`[5DollarFootballAPI] Rencontre non trouvée dans la couverture du compte : ${home} - ${away}.`);
    return null;
  }
  matches.sort((a,b) => Math.abs(new Date(a.kickoff_utc).getTime()-kickoff) - Math.abs(new Date(b.kickoff_utc).getTime()-kickoff));
  if (matches.length > 1 && Math.abs(new Date(matches[0].kickoff_utc).getTime()-kickoff) === Math.abs(new Date(matches[1].kickoff_utc).getTime()-kickoff)) {
    console.warn(`[5DollarFootballAPI] Rapprochement ambigu pour ${home} - ${away} : cotes ignorées.`);
    return null;
  }
  return matches[0];
}
function fiveDollarSnapshot(market, requiredKeys = []) {
  if (!market || typeof market !== 'object') return null;
  const complete = snapshot => snapshot && requiredKeys.length
    ? requiredKeys.every(key => Number.isFinite(Number(snapshot[key])) && Number(snapshot[key]) > 1)
    : snapshot && Object.values(snapshot).some(v => Number.isFinite(Number(v)) && Number(v) > 1);
  // closing est la dernière cote pré-match publiée ; inplay est volontairement exclu.
  if (complete(market.closing)) return market.closing;
  if (complete(market.opening)) return market.opening;
  return null;
}
function fiveDollarGoalLineKey(value) {
  const line = Number(value);
  // Le modèle courant calcule les lignes 0,5 / 1,5 / 2,5 / 3,5 / 4,5.
  // Ne jamais arrondir une ligne asiatique 2,75 en 2,8 ou 2,5.
  if (!Number.isFinite(line) || ![0.5,1.5,2.5,3.5,4.5].includes(line)) return null;
  return line.toFixed(1).replace('.', '_');
}
function fiveDollarGoalLineSnapshot(market) {
  for (const snapshot of [market?.closing, market?.opening]) {
    if (snapshot && fiveDollarGoalLineKey(snapshot.line) &&
        ['over','under'].every(key => Number.isFinite(Number(snapshot[key])) && Number(snapshot[key]) > 1)) return snapshot;
  }
  return null;
}
function fiveDollarOddsToRows(data) {
  const books = Array.isArray(data?.bookmakers) ? data.bookmakers : [];
  const bookmakers = [];
  for (const book of books) {
    const odds = book?.odds || {};
    const bets = [];
    const oneXtwo = fiveDollarSnapshot(odds['1x2'], ['home','draw','away']);
    if (oneXtwo) {
      const values = [
        { value: 'Home', odd: oneXtwo.home },
        { value: 'Draw', odd: oneXtwo.draw },
        { value: 'Away', odd: oneXtwo.away }
      ].filter(x => Number.isFinite(Number(x.odd)) && Number(x.odd) > 1);
      if (values.length === 3) bets.push({ name: 'Match Winner', values });
    }
    const goalLine = fiveDollarGoalLineSnapshot(odds.goal_line);
    const goalLineKey = goalLine ? fiveDollarGoalLineKey(goalLine.line) : null;
    if (goalLine && goalLineKey) {
      const line = Number(goalLine.line).toFixed(1);
      const values = [
        { value: `Over ${line}`, odd: goalLine.over },
        { value: `Under ${line}`, odd: goalLine.under }
      ].filter(x => Number.isFinite(Number(x.odd)) && Number(x.odd) > 1);
      if (values.length === 2) bets.push({ name: 'Over/Under Goals', values });
    }
    const fixedLines = Array.isArray(odds.goal_line_fixed) ? odds.goal_line_fixed : [];
    for (const item of fixedLines) {
      const snap = fiveDollarSnapshot(item, ['over','under']);
      const lineKey = fiveDollarGoalLineKey(item.line);
      if (!snap || !lineKey) continue;
      const line = Number(item.line).toFixed(1);
      const values = [
        { value: `Over ${line}`, odd: snap.over },
        { value: `Under ${line}`, odd: snap.under }
      ].filter(x => Number.isFinite(Number(x.odd)) && Number(x.odd) > 1);
      if (values.length === 2) bets.push({ name: 'Over/Under Goals', values });
    }
    const btts = fiveDollarSnapshot(odds.btts, ['yes','no']);
    if (btts) {
      const values = [
        { value: 'Yes', odd: btts.yes },
        { value: 'No', odd: btts.no }
      ].filter(x => Number.isFinite(Number(x.odd)) && Number(x.odd) > 1);
      if (values.length === 2) bets.push({ name: 'Both Teams to Score', values });
    }
    if (bets.length) bookmakers.push({ name: book.name || 'Bet365', bets });
  }
  return bookmakers.length ? [{ source: '5DollarFootballAPI', bookmakers }] : [];
}
async function getFiveDollarFootballRowsForFixture(fixture) {
  if (!String(process.env.FIVEDOLLAR_API_KEY || '').trim()) return [];
  // L'offre gratuite impose une attribution visible sur tout produit public.
  // Le drapeau ne doit être activé qu'après ajout du lien dans le pied de page du site.
  if (process.env.FIVEDOLLAR_ATTRIBUTION_CONFIRMED !== 'true') {
    if (!fiveDollarAttributionWarningLogged) {
      fiveDollarAttributionWarningLogged = true;
      console.warn('[5DollarFootballAPI] Clé détectée, mais source inactive : ajoutez l’attribution publique dans index.html puis définissez FIVEDOLLAR_ATTRIBUTION_CONFIRMED=true.');
    }
    return [];
  }
  const match = await getFiveDollarFixtureForMatch(fixture);
  if (!match?.id) return [];
  const cacheKey = String(match.id);
  let cached = fiveDollarOddsCache.get(cacheKey);
  if (!cached || cached.expiresAt <= Date.now()) {
    const data = await fiveDollarApiGet(`/fixtures/${encodeURIComponent(cacheKey)}/odds`);
    cached = { data, expiresAt: Date.now() + 12 * 60 * 1000 };
    fiveDollarOddsCache.set(cacheKey, cached);
  }
  const rows = fiveDollarOddsToRows(cached.data);
  console.info(`[5DollarFootballAPI] ${fixture.teams.home.name} - ${fixture.teams.away.name} : ${rows.reduce((n,row)=>n+row.bookmakers.length,0)} bookmaker(s), ${rows.reduce((n,row)=>n+row.bookmakers.reduce((m,b)=>m+b.bets.length,0),0)} marché(s) Bet365 exploitables.`);
  return rows;
}


// OddFeeds : agrégateur de cotes multi-bookmakers avec licence autorisant
// l'affichage des prix dérivés sur le site. Plan Free : 1 000 requêtes/mois,
// 10/minute ; les listes sont mises en cache et les cotes sont demandées par lots.
const ODDFEEDS_API_URL = 'https://oddfeeds.com/api/v1/feeds';
const oddFeedsCache = { countries:null, leagues:null, matches:null };
const oddFeedsOddsCache = new Map();
let oddFeedsRequestQueue = Promise.resolve();
let oddFeedsLastRequestAt = 0;
let oddFeedsPausedUntil = 0;
let oddFeedsPauseReason = '';
const ODDFEEDS_MIN_GAP_MS = 6100; // marge de sécurité sous les 10 requêtes/minute
const ODDFEEDS_CACHE_MS = 20 * 60 * 1000;
function oddFeedsUtcMs(value) {
  const raw = String(value || '').trim();
  if (!raw) return NaN;
  return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(raw) ? raw : `${raw}Z`);
}
function oddFeedsRetryDelay(response) {
  const raw = response?.headers?.get?.('retry-after');
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(24*60*60*1000, seconds*1000);
    const date = Date.parse(raw);
    if (Number.isFinite(date) && date > Date.now()) return Math.min(24*60*60*1000, date-Date.now());
  }
  return 60*1000;
}
async function oddFeedsPost(body) {
  const key = String(process.env.ODDFEEDS_KEY || '').trim();
  if (!key) return null;
  const run = async () => {
    if (Date.now() < oddFeedsPausedUntil) throw new Error(`OddFeeds suspendue (${oddFeedsPauseReason || 'limite API'} ; reprise dans ${Math.ceil((oddFeedsPausedUntil-Date.now())/1000)} s).`);
    const delay = Math.max(0, ODDFEEDS_MIN_GAP_MS - (Date.now()-oddFeedsLastRequestAt));
    if (delay) await wait(delay);
    if (Date.now() < oddFeedsPausedUntil) throw new Error('OddFeeds temporairement suspendue après une limitation API.');
    oddFeedsLastRequestAt = Date.now();
    const response = await fetch(ODDFEEDS_API_URL, {
      method:'POST', headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json',Accept:'application/json'},
      body:JSON.stringify(body), signal:AbortSignal.timeout(20000)
    });
    if (response.status === 429 || response.status >= 500) {
      const delayMs = response.status === 429 ? oddFeedsRetryDelay(response) : 30000;
      oddFeedsPausedUntil = Date.now()+delayMs;
      oddFeedsPauseReason = `HTTP ${response.status}`;
      const detail = await response.text().catch(()=> '');
      throw new Error(`HTTP ${response.status}${detail ? ` : ${detail.slice(0,160)}` : ''}; pause ${Math.ceil(delayMs/1000)} s`);
    }
    const payload = await response.json().catch(()=>null);
    if (!response.ok || payload?.status !== 'ok') throw new Error(`HTTP ${response.status}: ${payload?.error || 'réponse OddFeeds invalide'}`);
    return payload.data ?? null;
  };
  const task = oddFeedsRequestQueue.then(run,run);
  oddFeedsRequestQueue = task.then(()=>undefined,()=>undefined);
  return task;
}
async function oddFeedsCached(key, ttl, loader) {
  const entry = oddFeedsCache[key];
  if (entry && entry.expiresAt>Date.now()) return entry.data;
  const data = await loader();
  oddFeedsCache[key] = {data,expiresAt:Date.now()+ttl};
  return data;
}
async function getOddFeedsMatchIndex() {
  const countries = await oddFeedsCached('countries',ODDFEEDS_CACHE_MS,()=>oddFeedsPost({prematch:true,inplay:false}));
  if (!Array.isArray(countries) || !countries.length) return [];
  // Priorité aux championnats majeurs demandés ; inclut les compétitions
  // internationales lorsque le fournisseur les classe sous Europe/World.
  const wanted = new Set(['england','scotland','belgium','netherlands','portugal','spain','italy','germany','france','turkey','saudi arabia','ireland','cameroon','europe','world','international']);
  const selected = countries.filter(c=>wanted.has(normalizeOddsText(c.name)) && Number(c.prematch_leagues_cnt||0)>0);
  console.info(`[OddFeeds] ${selected.length} pays/territoire(s) prioritaires avec cotes pré-match détectés : ${selected.map(c=>c.name).join(', ') || 'aucun'}.`);
  if (!selected.length) return [];
  let leagues = await oddFeedsCached('leagues',ODDFEEDS_CACHE_MS,async()=>{
    const all=[];
    for (let i=0;i<selected.length;i+=100) {
      const batch = await oddFeedsPost({scope:'leagues',tournament_ids:selected.slice(i,i+100).map(c=>Number(c.id)).filter(Number.isFinite)});
      if (Array.isArray(batch)) all.push(...batch);
    }
    return all;
  });
  if (!Array.isArray(leagues)) leagues=[];
  const countryIds = new Set(selected.map(c=>Number(c.id)));
  const activeLeagueIds = [...new Set(leagues.filter(l=>countryIds.has(Number(l.tournament_id)) && Number(l.prematch_matches_cnt||0)>0).map(l=>Number(l.id)).filter(Number.isFinite))];
  if (!activeLeagueIds.length) return [];
  const matches = await oddFeedsCached('matches',12*60*1000,async()=>{
    const all=[];
    for (let i=0;i<activeLeagueIds.length;i+=100) {
      const batch=await oddFeedsPost({scope:'matches',league_ids:activeLeagueIds.slice(i,i+100)});
      if (Array.isArray(batch)) all.push(...batch);
    }
    return all;
  });
  const usableMatches=Array.isArray(matches)?matches:[];
  console.info(`[OddFeeds] Index prêt : ${activeLeagueIds.length} championnat(s) actif(s), ${usableMatches.length} match(s) pré-match indexé(s).`);
  return usableMatches;
}
function oddFeedsRowsToBookmakers(data) {
  const rows = Array.isArray(data?.prematch) ? data.prematch : [];
  const grouped = new Map();
  for (const row of rows) {
    // 1X2 temps réglementaire uniquement ; écarter live, lay et niveaux secondaires.
    if (Number(row.active)!==1 || Number(row.period_id)!==1 || Number(row.hc)!==0 ||
        ![2,3,4].includes(Number(row.type_id)) || Number(row.back_lay_id||0)!==0 || Number(row.order||1)!==1) continue;
    const price=Number(row.price);
    if (!Number.isFinite(price) || price<=1 || !row.bookmaker?.name) continue;
    const book=String(row.bookmaker.name);
    if (!grouped.has(book)) grouped.set(book,{name:book,values:{}});
    const target=grouped.get(book);
    const side=({2:'Home',3:'Draw',4:'Away'})[Number(row.type_id)];
    // Si doublon, conserver la meilleure cote valide du bookmaker.
    target.values[side]=Math.max(Number(target.values[side])||0,price);
  }
  const bookmakers=[];
  for (const book of grouped.values()) {
    if (['Home','Draw','Away'].every(k=>Number(book.values[k])>1)) {
      bookmakers.push({name:book.name,bets:[{name:'Match Winner',values:[
        {value:'Home',odd:book.values.Home},{value:'Draw',odd:book.values.Draw},{value:'Away',odd:book.values.Away}
      ]}]});
    }
  }
  return bookmakers;
}
async function preloadOddFeedsOddsForFixtures(fixtures) {
  if (!String(process.env.ODDFEEDS_KEY||'').trim() || !Array.isArray(fixtures) || !fixtures.length) return;
  const matches=await getOddFeedsMatchIndex();
  const matched=[];
  for (const fixture of fixtures) {
    const kickoff=new Date(fixture?.fixture?.date).getTime();
    if (!Number.isFinite(kickoff) || kickoff<=Date.now()) continue;
    const match=matches.find(m=>teamNamesMatch(m?.teams?.home,fixture?.teams?.home?.name) &&
      teamNamesMatch(m?.teams?.away,fixture?.teams?.away?.name) && Math.abs(oddFeedsUtcMs(m.start)-kickoff)<=6*60*60*1000 &&
      Number(m?.active?.prematch)===1);
    if (match?.id) matched.push(match);
    else console.info(`[OddFeeds] Aucun rapprochement exact pour ${fixture?.teams?.home?.name||'?'} - ${fixture?.teams?.away?.name||'?'} .`);
  }
  const ids=[...new Set(matched.map(m=>Number(m.id)).filter(Number.isFinite))]
    .filter(id=>{const c=oddFeedsOddsCache.get(String(id));return !c||c.expiresAt<=Date.now();});
  console.info(`[OddFeeds] Correspondance des rencontres : ${matched.length}/${fixtures.length} ; ${ids.length} match(s) nécessitent une actualisation des cotes.`);
  // Un appel OddFeeds couvre jusqu'à 25 matchs pour une seule unité de quota.
  for (let i=0;i<ids.length;i+=25) {
    const batch=ids.slice(i,i+25);
    const data=await oddFeedsPost({scope:'odds',match_ids:batch,odd_type_ids:[2,3,4],odd_period_ids:[1]});
    const prematch=Array.isArray(data?.prematch)?data.prematch:[];
    const inplay=Array.isArray(data?.inplay)?data.inplay:[];
    for (const id of batch) {
      oddFeedsOddsCache.set(String(id),{data:{prematch:prematch.filter(row=>String(row.match_id)===String(id)),inplay:inplay.filter(row=>String(row.match_id)===String(id))},expiresAt:Date.now()+8*60*1000});
    }
    console.info(`[OddFeeds] Lot ${Math.floor(i/25)+1}: ${batch.length} match(s) interrogé(s) en une requête.`);
  }
}
async function getOddFeedsRowsForFixture(fixture) {
  if (!String(process.env.ODDFEEDS_KEY||'').trim()) return [];
  const fixtureTime=new Date(fixture?.fixture?.date).getTime();
  if (!Number.isFinite(fixtureTime) || fixtureTime<=Date.now()) return [];
  const matches=await getOddFeedsMatchIndex();
  const match=matches.find(m=>teamNamesMatch(m?.teams?.home,fixture?.teams?.home?.name) &&
    teamNamesMatch(m?.teams?.away,fixture?.teams?.away?.name) && Math.abs(oddFeedsUtcMs(m.start)-fixtureTime)<=6*60*60*1000 &&
    Number(m?.active?.prematch)===1);
  if (!match?.id) return [];
  const cacheKey=String(match.id);
  let cached=oddFeedsOddsCache.get(cacheKey);
  if (!cached || cached.expiresAt<=Date.now()) {
    await preloadOddFeedsOddsForFixtures([fixture]);
    cached=oddFeedsOddsCache.get(cacheKey);
  }
  const bookmakers=oddFeedsRowsToBookmakers(cached?.data);
  console.info(`[OddFeeds] ${fixture.teams.home.name} - ${fixture.teams.away.name}: ${bookmakers.length} bookmaker(s) avec 1X2 complet.`);
  return bookmakers.length?[{source:'OddFeeds',bookmakers}]:[];
}

function normalizeOddsText(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
}
function oddsMarketMatch(market, betName, valueName) {
  const bet = normalizeOddsText(betName), value = normalizeOddsText(valueName);
  if (['1','N','2'].includes(market)) {
    if (!bet.includes('match winner') && !bet.includes('winner') && bet !== 'h2h') return false;
    return market === '1' ? value === 'home' || value === '1' : market === 'N' ? value === 'draw' || value === 'x' : value === 'away' || value === '2';
  }
  if (['1X','X2','12'].includes(market)) {
    if (!bet.includes('double chance')) return false;
    return market === '1X' ? value.includes('home') && value.includes('draw') : market === 'X2' ? value.includes('draw') && value.includes('away') : value.includes('home') && value.includes('away');
  }
  if (market.startsWith('OVER_') || market.startsWith('UNDER_')) {
    if (!bet.includes('over under') && !bet.includes('goals') && bet !== 'totals') return false;
    const side = market.startsWith('OVER_') ? 'over' : 'under';
    const lineMatch = market.match(/_(\d)_(\d)$/);
    if (!lineMatch) return false;
    const line = `${lineMatch[1]}.${lineMatch[2]}`;
    const pointMatch = value.match(/(?:over|under)\s*(\d+\.\d+)/);
    return value.startsWith(side) && (pointMatch ? pointMatch[1] === line : value.includes(line));
  }
  if (market === 'BTTS_YES' || market === 'BTTS_NO') {
    if (!bet.includes('both teams') && !bet.includes('both team') && bet !== 'btts') return false;
    return market === 'BTTS_YES' ? value === 'yes' : value === 'no';
  }
  return false;
}
function bookmakerFairProbability(market, bet) {
  const selected = (bet.values || []).find(option => oddsMarketMatch(market, bet.name, option.value));
  if (!selected) return null;
  let peerOptions = bet.values || [];
  if (market.startsWith('OVER_') || market.startsWith('UNDER_')) {
    const lineMatch = market.match(/_(\d)_(\d)$/);
    if (!lineMatch) return null;
    const line = `${lineMatch[1]}.${lineMatch[2]}`;
    peerOptions = peerOptions.filter(option => {
      const value = normalizeOddsText(option.value);
      return value.startsWith('over') || value.startsWith('under')
        ? value.includes(line) : false;
    });
  } else if (market === 'BTTS_YES' || market === 'BTTS_NO') {
    peerOptions = peerOptions.filter(option => ['yes','no'].includes(normalizeOddsText(option.value)));
  }
  const prices = peerOptions.map(option => Number(String(option.odd || '').replace(',', '.')))
    .filter(price => Number.isFinite(price) && price > 1);
  if (prices.length < 2) return null;
  const selectedPrice = Number(String(selected.odd || '').replace(',', '.'));
  if (!Number.isFinite(selectedPrice) || selectedPrice <= 1) return null;
  const implied = 1 / selectedPrice;
  const overround = prices.reduce((sum, price) => sum + 1 / price, 0);
  return overround > 0 ? implied / overround * 100 : null;
}
function attachOddsAndFilterMarkets(markets, oddsRows) {
  const choices = [];
  for (const market of markets || []) {
    let best = null;
    // Évaluer chaque bookmaker séparément : choisir d'abord la cote la plus haute
    // pouvait masquer un autre bookmaker offrant un meilleur avantage statistique.
    for (const row of (oddsRows || [])) {
      for (const bookmaker of (row.bookmakers || [])) {
        for (const bet of (bookmaker.bets || [])) {
          const selected = (bet.values || []).find(option => oddsMarketMatch(market.market, bet.name, option.value));
          if (!selected) continue;
          const odd = Number(String(selected.odd || '').replace(',', '.'));
          const fairProbability = bookmakerFairProbability(market.market, bet);
          if (!Number.isFinite(odd) || odd < 1.20 || fairProbability === null) continue;

          const finalProbability = 0.80 * Number(market.ownProbability) + 0.20 * fairProbability;
          const probability = Number(Math.max(0, Math.min(100, finalProbability)).toFixed(1));
          const edge = Number((probability - fairProbability).toFixed(2));
          const expectedValue = Number(((probability / 100) * odd - 1).toFixed(4));
          // Les critères de prudence restent inchangés : avantage >= 1,5 point
          // et espérance positive. On compare ensuite les options admissibles.
          if (edge < 1.5 || expectedValue <= 0) continue;
          const candidate = {
            ...market, odds: Number(odd.toFixed(2)), bookmaker: bookmaker.name || 'Bookmaker non précisé',
            oddsSource: row.source || 'Bookmaker', oddsProbability: Number(fairProbability.toFixed(2)),
            ownWeight: 80, oddsWeight: 20, edge, expectedValue, probability, eligible: true
          };
          if (!best || candidate.edge > best.edge ||
              (candidate.edge === best.edge && candidate.expectedValue > best.expectedValue) ||
              (candidate.edge === best.edge && candidate.expectedValue === best.expectedValue && candidate.odds > best.odds)) {
            best = candidate;
          }
        }
      }
    }
    if (best) choices.push(best);
  }
  return choices.sort((a, b) => b.edge - a.edge || b.probability - a.probability || b.expectedValue - a.expectedValue);
}

// Règle automatiquement les pronostics du moteur à partir des scores officiels.
// Les tickets manuels sans source_fixture_id restent gérables depuis l'administration.
let autoSettlementRunning = false;
function evaluateMarketResult(market, homeGoals, awayGoals) {
  const total = homeGoals + awayGoals;
  switch (market) {
    case '1': return homeGoals > awayGoals;
    case 'N': return homeGoals === awayGoals;
    case '2': return awayGoals > homeGoals;
    case '1X': return homeGoals >= awayGoals;
    case 'X2': return awayGoals >= homeGoals;
    case '12': return homeGoals !== awayGoals;
    case 'OVER_0_5': return total >= 1;
    case 'UNDER_0_5': return total < 1;
    case 'OVER_1_5': return total >= 2;
    case 'UNDER_1_5': return total < 2;
    case 'OVER_2_5': return total >= 3;
    case 'UNDER_2_5': return total < 3;
    case 'OVER_3_5': return total >= 4;
    case 'UNDER_3_5': return total < 4;
    case 'OVER_4_5': return total >= 5;
    case 'UNDER_4_5': return total < 5;
    case 'BTTS_YES': return homeGoals > 0 && awayGoals > 0;
    case 'BTTS_NO': return homeGoals === 0 || awayGoals === 0;
    default: return null;
  }
}
function findTicketMarket(ticket) {
  const markets = Array.isArray(ticket.markets) ? ticket.markets : [];
  const prediction = String(ticket.prediction || '').trim().toLocaleLowerCase('fr');
  if (!markets.length || !prediction) return null;
  // Un ticket à marché unique peut être réglé sans dépendre du libellé affiché,
  // qui varie parfois entre les versions du moteur. Plusieurs marchés restent
  // volontairement ambigus si aucun choix exact n'est identifiable.
  if (markets.length === 1) return markets[0];
  const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr').replace(/[^a-z0-9]+/g, ' ').trim();
  const p = normalize(prediction);
  const matches = markets.filter(m => {
    const label = normalize(m.label);
    const code = normalize(m.market);
    return (label && (p === label || p.startsWith(label + ' ') || label.startsWith(p))) ||
      (code && (p === code || p.includes(' ' + code + ' ') || p.startsWith(code + ' ')));
  });
  return matches.length === 1 ? matches[0] : null;
}
function learningTeamKey(name) {
  return normalizeOddsText(name).replace(/\b(fc|cf|afc|sc|club|football club)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
async function recordLearningFromSettledTicket(ticket, market, homeGoals, awayGoals, won) {
  const confidence = Number(market.probability);
  const odds = Number(market.odds);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO learning_predictions(ticket_id,fixture_id,home,away,league,market,confidence,odds,outcome,home_goals,away_goals)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(ticket_id) DO NOTHING RETURNING id`,
      [ticket.id, ticket.source_fixture_id || `${settlementTeamKey(ticket.home)}_${settlementTeamKey(ticket.away)}_${settlementLocalDate(ticket.kickoff)}`, ticket.home, ticket.away, ticket.league, market.market,
       Number.isFinite(confidence) ? confidence : null, Number.isFinite(odds) ? odds : null,
       won ? 'won' : 'lost', homeGoals, awayGoals]
    );
    if (!inserted.rowCount) { await client.query('COMMIT'); return; }
    const teams = [
      { name: ticket.home, gf: homeGoals, ga: awayGoals },
      { name: ticket.away, gf: awayGoals, ga: homeGoals }
    ];
    for (const team of teams) {
      const key = learningTeamKey(team.name);
      if (!key) continue;
      const result = team.gf > team.ga ? 'wins' : team.gf === team.ga ? 'draws' : 'losses';
      await client.query(
        `INSERT INTO team_learning_profiles(team_key,team_name,league,played,${result},goals_for,goals_against)
         VALUES($1,$2,$3,1,1,$4,$5)
         ON CONFLICT(team_key,league) DO UPDATE SET
           team_name=EXCLUDED.team_name, played=team_learning_profiles.played+1,
           wins=team_learning_profiles.wins+EXCLUDED.wins,
           draws=team_learning_profiles.draws+EXCLUDED.draws,
           losses=team_learning_profiles.losses+EXCLUDED.losses,
           goals_for=team_learning_profiles.goals_for+EXCLUDED.goals_for,
           goals_against=team_learning_profiles.goals_against+EXCLUDED.goals_against,
           updated_at=NOW()`,
        [key, team.name, ticket.league, team.gf, team.ga]
      );
    }
    await client.query(
      `INSERT INTO market_learning_stats(league,market,predictions,wins,confidence_sum)
       VALUES($1,$2,1,$3,$4)
       ON CONFLICT(league,market) DO UPDATE SET predictions=market_learning_stats.predictions+1,
         wins=market_learning_stats.wins+EXCLUDED.wins,
         confidence_sum=market_learning_stats.confidence_sum+EXCLUDED.confidence_sum,updated_at=NOW()`,
      [ticket.league, market.market, won ? 1 : 0, Number.isFinite(confidence) ? confidence : 0]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
async function getLearningContext(homeName, awayName, league) {
  const [home, away, marketStats] = await Promise.all([
    pool.query('SELECT * FROM team_learning_profiles WHERE team_key=$1 AND league=$2', [learningTeamKey(homeName), league]),
    pool.query('SELECT * FROM team_learning_profiles WHERE team_key=$1 AND league=$2', [learningTeamKey(awayName), league]),
    pool.query('SELECT market,predictions,wins,confidence_sum FROM market_learning_stats WHERE league=$1', [league])
  ]);
  return { home: home.rows[0] || null, away: away.rows[0] || null, markets: marketStats.rows };
}
function applyLearningToMarkets(markets, learning) {
  const teamRate = row => row && Number(row.played) >= 3
    ? (Number(row.wins) + Number(row.draws) * 0.5) / Number(row.played) : null;
  const h = teamRate(learning.home), a = teamRate(learning.away);
  const teamAdjustment = h !== null && a !== null ? Math.max(-3, Math.min(3, (h-a)*6)) : 0;
  return markets.map(m => {
    let adjustment = 0;
    if (m.market === '1') adjustment += teamAdjustment;
    if (m.market === '2') adjustment -= teamAdjustment;
    const history = learning.markets.find(x => x.market === m.market && Number(x.predictions) >= 8);
    if (history) {
      const hitRate = Number(history.wins) / Number(history.predictions) * 100;
      const avgConfidence = Number(history.confidence_sum) / Number(history.predictions);
      // Calibration prudente : correction plafonnée à +/- 2 points, uniquement après 8 résultats.
      adjustment += Math.max(-2, Math.min(2, (hitRate-avgConfidence)*0.10));
    }
    const ownProbability = Number(Math.max(0, Math.min(100, Number(m.ownProbability ?? m.probability)+adjustment)).toFixed(2));
    return { ...m, ownProbability, probability: ownProbability,
      learningAdjustment: Number(adjustment.toFixed(1)) };
  });
}
function settlementTeamKey(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\b(fc|cf|sc|ac|as|afc|club|football|the|city|united)\b/g, ' ')
    .replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
}
function settlementLocalDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone:'Africa/Douala', year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(date);
  return `${parts.find(x=>x.type==='year').value}-${parts.find(x=>x.type==='month').value}-${parts.find(x=>x.type==='day').value}`;
}
function settlementNameScore(expected, actual) {
  const a = settlementTeamKey(expected), b = settlementTeamKey(actual);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const at = new Set(a.split(' ').filter(x => x.length > 1));
  const bt = new Set(b.split(' ').filter(x => x.length > 1));
  if (!at.size || !bt.size) return 0;
  const overlap = [...at].filter(x => bt.has(x)).length;
  const containment = a.replace(/ /g, '').includes(b.replace(/ /g, '')) || b.replace(/ /g, '').includes(a.replace(/ /g, ''));
  return containment ? 0.9 : overlap / Math.max(at.size, bt.size);
}
function settlementNamesMatch(ticket, home, away) {
  return settlementNameScore(ticket.home, home) >= 0.8 && settlementNameScore(ticket.away, away) >= 0.8;
}
async function getFixtureResultByMatchDetails(ticket) {
  if (!ticket?.home || !ticket?.away || !ticket?.kickoff) return null;
  const wantedDate=settlementLocalDate(ticket.kickoff);
  if (!wantedDate) return null;
  const results=[];
  const successfulSources = new Set();
  const add=(source,row)=>{
    if(!row || !['FT','AET','PEN'].includes(String(row.status||'').toUpperCase())) return;
    if(!settlementNamesMatch(ticket,row.homeName,row.awayName)) return;
    if(settlementLocalDate(row.date)!==wantedDate) return;
    const kickoffGap=Math.abs(new Date(row.date).getTime()-new Date(ticket.kickoff).getTime());
    if(!Number.isFinite(kickoffGap)||kickoffGap>8*60*60*1000) return;
    const home=Number(row.home),away=Number(row.away);
    if(Number.isInteger(home)&&Number.isInteger(away)&&home>=0&&away>=0) {
      results.push({source,home,away,exactNames:settlementNameScore(ticket.home,row.homeName)===1 && settlementNameScore(ticket.away,row.awayName)===1,kickoffGap});
    }
  };
  const compactDate=wantedDate.replace(/-/g,'');
  const jobs=[];
  // ESPN : tableau des scores public, sans identifiant de match préalablement connu.
  jobs.push((async()=>{
    const response=await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${compactDate}`,{headers:{Accept:'application/json','User-Agent':'DICTATEUR-PRONOS/1.2'},signal:AbortSignal.timeout(12000)});
    if(!response.ok) throw new Error(`ESPN date scoreboard HTTP ${response.status}`);
    const payload=await response.json(); successfulSources.add('ESPN');
    for(const event of payload.events||[]){
      const comp=event.competitions?.[0], teams=comp?.competitors||[];
      const h=teams.find(x=>x.homeAway==='home'),a=teams.find(x=>x.homeAway==='away');
      add('ESPN', {homeName:h?.team?.displayName||h?.team?.name,awayName:a?.team?.displayName||a?.team?.name,date:event.date||comp?.date,status:comp?.status?.type?.completed?'FT':'NS',home:h?.score,away:a?.score});
    }
  })());
  if(footballDataToken()) jobs.push((async()=>{
    const payload=await footballDataGet(`/matches?dateFrom=${wantedDate}&dateTo=${wantedDate}`,10*60*1000); successfulSources.add('Football-Data.org');
    for(const match of payload?.matches||[]){
      const row=normalizeFootballDataMatch(match);
      if(row)add('Football-Data.org',{homeName:row.teams.home.name,awayName:row.teams.away.name,date:row.fixture.date,status:row.fixture.status.short,home:row.goals.home,away:row.goals.away});
    }
  })());
  jobs.push((async()=>{
    const payload=await theSportsDbJson(`eventsday.php?d=${wantedDate}&s=Soccer`,10*60*1000); successfulSources.add('TheSportsDB');
    const events=Array.isArray(payload?.events)?payload.events:[];
    for(const event of events){
      const row=normalizeTheSportsDbPastEvent(event);
      if(row)add('TheSportsDB',{homeName:row.teams.home.name,awayName:row.teams.away.name,date:row.fixture.date,status:row.fixture.status.short,home:row.goals.home,away:row.goals.away});
    }
  })());
  const settled=await Promise.allSettled(jobs);
  settled.forEach((r,i)=>{if(r.status==='rejected')console.warn(`[Règlement sans ID] Source ${i+1} indisponible:`,r.reason?.message||r.reason);});
  if(!results.length)return null;
  const byScore=new Map();
  for(const result of results){const key=`${result.home}-${result.away}`;byScore.set(key,(byScore.get(key)||[]).concat(result));}
  const ranked=[...byScore.entries()].sort((a,b)=>new Set(b[1].map(x=>x.source)).size-new Set(a[1].map(x=>x.source)).size);
  const bestSources = ranked.length ? [...new Set(ranked[0][1].map(x=>x.source))] : [];
  if(!ranked.length)return null;
  // Deux sources distinctes concordantes restent la règle normale.
  // Une seule source est admise uniquement si une seule source a répondu,
  // avec noms strictement identiques, date locale identique et horaire proche.
  const singleSourceSafe = successfulSources.size === 1 && bestSources.length === 1 &&
    ranked[0][1].some(x => x.exactNames && x.kickoffGap <= 3*60*60*1000);
  if(bestSources.length < 2 && !singleSourceSafe){
    console.warn(`[Règlement sans ID] ${ticket.home} - ${ticket.away}: score non confirmé ; ${successfulSources.size} source(s) disponible(s), correspondance insuffisante.`);
    return null;
  }
  if(ranked.length>1 && new Set(ranked[0][1].map(x=>x.source)).size===new Set(ranked[1][1].map(x=>x.source)).size)return null;
  const [scoreKey,rows]=ranked[0];
  const sources=[...new Set(rows.map(x=>x.source))];
  console.info(`[Règlement sans ID] ${ticket.home} - ${ticket.away}: score ${scoreKey} confirmé par ${sources.join(', ')}${singleSourceSafe?' (source unique, correspondance exacte)':''}.`);
  const [home,away]=scoreKey.split('-').map(Number);
  return {home,away,sources,matchedBy:'teams_date'};
}


async function getTennisWinnerFromSources(ticket) {
  try {
    const parts=String(ticket.source_fixture_id||'').split(':');
    const tour=String(parts[1]||'').toLowerCase();
    if(!['atp','wta'].includes(tour)) return null;
    const dateKey=tennisCompactDate(ticket.kickoff);
    const result=await fetchTennisScoreboard(tour,dateKey);
    const home=tennisNameKey(ticket.home), away=tennisNameKey(ticket.away);
    const rows=result.matches.filter(m=>m.completed && m.winner &&
      ((tennisNameKey(m.playerA)===home && tennisNameKey(m.playerB)===away) ||
       (tennisNameKey(m.playerA)===away && tennisNameKey(m.playerB)===home)) &&
      Math.abs(new Date(m.date).getTime()-new Date(ticket.kickoff).getTime())<=6*60*60*1000);
    if(rows.length!==1) return null;
    return rows[0].winner;
  } catch(e) {
    console.warn(`[Règlement tennis] Résultat non confirmé pour ${ticket.home} - ${ticket.away}: ${String(e.message||e)}`);
    return null;
  }
}

async function getFixtureResultFromSources(ticket) {
  const rawId = String(ticket.source_fixture_id || '');
  const split = rawId.indexOf(':');
  if (split < 0) return getFixtureResultByMatchDetails(ticket);
  const source = rawId.slice(0, split), id = rawId.slice(split + 1);
  try {
    if (source === 'sportmonks' && process.env.SPORTMONKS_API_TOKEN) {
      const url = new URL(`https://api.sportmonks.com/v3/football/fixtures/${encodeURIComponent(id)}`);
      url.searchParams.set('api_token', process.env.SPORTMONKS_API_TOKEN);
      url.searchParams.set('include','participants;scores;state');
      const response = await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(12000)});
      if (!response.ok) throw new Error(`Sportmonks score HTTP ${response.status}`);
      const payload=await response.json(); const row=payload.data;
      const state=String(row?.state?.short_code || '').toUpperCase();
      const scores=Array.isArray(row?.scores)?row.scores:[];
      const current=scores.filter(x=>String(x.description||'').toUpperCase()==='CURRENT');
      const home=Number(current.find(x=>String(x.score?.participant||'').toLowerCase()==='home')?.score?.goals);
      const away=Number(current.find(x=>String(x.score?.participant||'').toLowerCase()==='away')?.score?.goals);
      if (!['FT','AET','PEN'].includes(state) || !Number.isInteger(home) || !Number.isInteger(away)) return getFixtureResultByMatchDetails(ticket);
      return {home,away};
    }
    if (source === 'football-data' && footballDataToken()) {
      const payload=await footballDataGet(`/matches/${encodeURIComponent(id)}`,30*60*1000);
      const row=normalizeFootballDataMatch(payload?.match || payload);
      if (!row || row.fixture.status.short!=='FT') return getFixtureResultByMatchDetails(ticket);
      const home=Number(row.goals?.home),away=Number(row.goals?.away);
      return Number.isInteger(home)&&Number.isInteger(away)?{home,away}:null;
    }
    if (source === 'openligadb' && process.env.OPENLIGADB_ENABLED === 'true') {
      const payload=await openLigaGet(`/getmatchdata/${encodeURIComponent(id)}`,30*60*1000);
      const row=normalizeOpenLigaMatch(payload);
      return row?.fixture.status.short==='FT' && Number.isInteger(row.goals.home) && Number.isInteger(row.goals.away) ? {home:row.goals.home,away:row.goals.away}:getFixtureResultByMatchDetails(ticket);
    }
    if (source === 'thesportsdb') {
      const payload=await theSportsDbJson(`lookupevent.php?id=${encodeURIComponent(id)}`,30*60*1000);
      const event=Array.isArray(payload?.events)?payload.events[0]:null;
      const row=event?normalizeTheSportsDbPastEvent(event):null;
      return row?{home:row.goals.home,away:row.goals.away}:getFixtureResultByMatchDetails(ticket);
    }
    if (source === 'espn') {
      const response=await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/summary?event=${encodeURIComponent(id)}`,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(12000)});
      if(!response.ok)return getFixtureResultByMatchDetails(ticket);
      const payload=await response.json(); const competition=payload?.header?.competitions?.[0];
      if(!competition?.status?.type?.completed)return getFixtureResultByMatchDetails(ticket);
      const competitors=competition.competitors||[];
      const home=Number(competitors.find(x=>x.homeAway==='home')?.score),away=Number(competitors.find(x=>x.homeAway==='away')?.score);
      return Number.isInteger(home)&&Number.isInteger(away)?{home,away}:null;
    }
  } catch(error) { console.warn(`[Règlement] ${source} indisponible pour ${id}:`,error.message); }
  return getFixtureResultByMatchDetails(ticket);
}
async function settleAutomaticTickets() {
  if (autoSettlementRunning) return { checked: 0, settled: 0 };
  autoSettlementRunning = true;
  let checked=0,settled=0;
  try {
    const pending=await pool.query(`SELECT id,source_fixture_id,home,away,league,kickoff,prediction,markets,sport FROM tickets WHERE result_status='pending' AND kickoff IS NOT NULL AND kickoff <= NOW()-INTERVAL '90 minutes' ORDER BY kickoff ASC LIMIT 150`);
    for (const ticket of pending.rows) {
      checked++;
      if(String(ticket.sport||'football').toLowerCase()==='tennis') {
        const winner=await getTennisWinnerFromSources(ticket);
        const market=findTicketMarket(ticket);
        if(!winner || !market || market.market!=='tennis_winner' || !market.pick) continue;
        const won=tennisNameKey(winner)===tennisNameKey(market.pick);
        const update=await pool.query(`UPDATE tickets SET result_status=$1 WHERE id=$2 AND result_status='pending'`,[won?'won':'lost',ticket.id]);
        if(update.rowCount) settled++;
        continue;
      }
      const score=await getFixtureResultFromSources(ticket);
      if(!score)continue;
      const market=findTicketMarket(ticket);
      if(!market)continue;
      const won=evaluateMarketResult(market.market,score.home,score.away);
      if(won===null)continue;
      const update=await pool.query(`UPDATE tickets SET result_status=$1 WHERE id=$2 AND result_status='pending'`,[won?'won':'lost',ticket.id]);
      if(update.rowCount){settled++;await recordLearningFromSettledTicket(ticket,market,score.home,score.away,won);}
    }
    if(checked||settled)console.log(`[Règlement multi-sources] ${settled} ticket(s) réglé(s), ${checked} vérifié(s).`);
    return {checked,settled};
  } finally { autoSettlementRunning=false; }
}

function formText(form) {
  if (!form || !form.played) return 'Forme récente indisponible : aucune rencontre terminée reçue de la source.';
  return `${form.played} derniers matchs (${form.sequence.join('-')}) : ${form.wins} victoire(s), ${form.draws} nul(s), ${form.losses} défaite(s) ; ${form.goalsFor} but(s) marqué(s), ${form.goalsAgainst} encaissé(s), moyenne ${form.avgFor} marqué(s) et ${form.avgAgainst} encaissé(s)/match ; ${form.cleanSheets} clean sheet(s), ${form.failedToScore} match(s) sans marquer, ${form.over15} match(s) à 2 buts ou plus, ${form.bothScored} match(s) où les deux équipes ont marqué ; ${form.points} point(s).`;
}

async function getAutoDailyUsage(db = pool) {
  const today = doualaDate();
  // Seuls les pronostics classiques réellement actifs et encore jouables
  // consomment le quota du jour. Les tickets archivés, déjà commencés ou
  // d'une autre date ne doivent pas bloquer le moteur.
  const result = await queryWithTransientRetry(db, `
    SELECT COUNT(*)::int AS published FROM tickets
      WHERE source_fixture_id IS NOT NULL
        AND status='published' AND result_status='pending'
        AND kickoff IS NOT NULL AND kickoff > NOW()
        AND (kickoff AT TIME ZONE 'Africa/Douala')::date = $1::date
  `, [today], 'comptage du quota publié');
  const published = Number(result.rows[0]?.published || 0);
  const pendingResult = await queryWithTransientRetry(db, `
    SELECT COUNT(*)::int AS pending FROM auto_prediction_reviews
    WHERE status='pending'
      AND (created_at AT TIME ZONE 'Africa/Douala')::date = $1::date
  `, [today], 'comptage de la file en attente');
  const pending = Number(pendingResult.rows[0]?.pending || 0);
  const used = published + pending;
  // Les propositions sous 55 % sont rejetées et ne consomment aucune place quotidienne.
  return { published, pending, used, remaining: Math.max(0, AUTO_DAILY_LIMIT - used) };
}

async function markAutoFixtureScanned(fixtureId, outcome) {
  await pool.query(`INSERT INTO auto_engine_scans(fixture_id,scan_date,outcome)
    VALUES($1,$2,$3) ON CONFLICT(fixture_id,scan_date) DO UPDATE
    SET outcome=EXCLUDED.outcome, scanned_at=NOW()`, [String(fixtureId), doualaDate(), outcome]);
}


// GOAL API : fournisseur membre du collectif (fixtures + historiques d'équipe).
// Cache mémoire, requêtes datées et aucun recours aux prédictions/cotes payantes de l'API.
const goalApiCache = new Map();
let goalApiPausedUntil = 0;
function goalApiKey() { return process.env.GOAL_API_KEY || ''; }
async function goalApiGet(pathname, ttlMs = 30 * 60 * 1000) {
  const key = goalApiKey();
  if (!key) throw new Error('GOAL_API_KEY absente');
  if (Date.now() < goalApiPausedUntil) throw new Error(`GOAL API en pause après limitation (reprise dans ${Math.ceil((goalApiPausedUntil-Date.now())/60000)} min)`);
  const cached = goalApiCache.get(pathname);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const response = await fetch(`https://api.goal-api.com/v1${pathname}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'DICTATEUR-PRONOS/1.0' },
    signal: AbortSignal.timeout(14000)
  });
  if (response.status === 429) {
    const retry = Number(response.headers.get('Retry-After'));
    goalApiPausedUntil = Date.now() + Math.max(5, Math.min(60, Number.isFinite(retry) && retry > 0 ? retry : 15*60)) * 1000;
    throw new Error(`GOAL API HTTP 429 ; pause automatique jusqu'à ${new Date(goalApiPausedUntil).toISOString()}`);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`GOAL API HTTP ${response.status}${detail ? ` : ${detail.slice(0,160)}` : ''}`);
  }
  const payload = await response.json();
  if (payload?.success === false) throw new Error(`GOAL API réponse success=false : ${payload.message || 'erreur fournisseur'}`);
  const data = payload?.data ?? payload;
  goalApiCache.set(pathname, { data, expiresAt: Date.now() + ttlMs });
  const remaining = response.headers.get('X-RateLimit-Remaining');
  if (remaining !== null) console.info(`[GOAL API] Quota restant annoncé : ${remaining}.`);
  return data;
}
function goalApiRows(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ['fixtures','matches','results','items']) if (Array.isArray(payload?.[key])) return payload[key];
  return [];
}
function normalizeGoalApiFixture(row) {
  const home = row?.homeTeam || row?.home || row?.teams?.home;
  const away = row?.awayTeam || row?.away || row?.teams?.away;
  const kickoff = row?.kickoffUtc || row?.utcDate || row?.date || row?.fixture?.date;
  const id = row?.id || row?.fixtureId || row?.fixture?.id;
  const homeName = typeof home === 'string' ? home : (home?.name || home?.teamName || home?.displayName);
  const awayName = typeof away === 'string' ? away : (away?.name || away?.teamName || away?.displayName);
  const homeId = typeof home === 'object' ? (home?.id || home?.teamId) : null;
  const awayId = typeof away === 'object' ? (away?.id || away?.teamId) : null;
  if (!id || !homeName || !awayName || !kickoff || !Number.isFinite(new Date(kickoff).getTime())) return null;
  const statusRaw = String(row?.status?.short || row?.status || row?.matchStatus || row?.state || 'NS').toUpperCase();
  const finished = ['FT','AET','PEN','FINISHED','FULL_TIME','COMPLETED'].includes(statusRaw);
  const live = ['LIVE','IN_PLAY','1H','2H','HT','HALF_TIME'].includes(statusRaw);
  const status = finished ? 'FT' : live ? 'LIVE' : (statusRaw.includes('POST') ? 'PST' : 'NS');
  const scoreHome = row?.score?.fullTime?.home ?? row?.score?.home ?? row?.homeScore ?? row?.goals?.home ?? null;
  const scoreAway = row?.score?.fullTime?.away ?? row?.score?.away ?? row?.awayScore ?? row?.goals?.away ?? null;
  const league = (typeof row?.league === 'string' ? row.league : null) || row?.league?.name || row?.league?.title || (typeof row?.competition === 'string' ? row.competition : null) || row?.competition?.name || row?.competition?.title || row?.tournament?.name || row?.tournament?.title || row?.leagueName || row?.competitionName || row?.tournamentName || 'Football';
  return {
    fixture: { id: `goal-api:${id}`, date: new Date(kickoff).toISOString(), status: { short: status } },
    teams: { home: { id: homeId ? `goal-api-team:${homeId}` : homeName, name: homeName }, away: { id: awayId ? `goal-api-team:${awayId}` : awayName, name: awayName } },
    goals: { home: scoreHome, away: scoreAway }, league: { name: league }, source: 'GOAL API'
  };
}
async function getGoalApiTodayFixtures() {
  if (!goalApiKey()) return [];
  const dates = [0,1,2,3].map(offset => doualaDateOffset(offset));
  const settled = await Promise.allSettled(dates.map(date => goalApiGet(`/fixtures/date/${encodeURIComponent(date)}`, 25*60*1000)));
  const rows = [];
  settled.forEach((result, index) => {
    if (result.status === 'rejected') { console.warn(`[GOAL API] Calendrier ${dates[index]} indisponible : ${result.reason?.message || result.reason}`); return; }
    rows.push(...goalApiRows(result.value).map(normalizeGoalApiFixture).filter(Boolean));
  });
  const unique = [...new Map(rows.map(row => [String(row.fixture.id), row])).values()]
    .filter(row => new Date(row.fixture.date) > new Date() && !['FT','AET','PEN','CANC','PST'].includes(row.fixture.status.short));
  console.info(`[GOAL API] ${unique.length} rencontre(s) futures normalisées sur ${dates.length} journées consultées.`);
  return unique;
}
async function getGoalApiTeamForm(teamId) {
  const rawId = String(teamId || '').startsWith('goal-api-team:') ? String(teamId).slice('goal-api-team:'.length) : '';
  if (!rawId || !goalApiKey()) return null;
  const payload = await goalApiGet(`/teams/${encodeURIComponent(rawId)}/results`, 6*60*60*1000);
  const rows = goalApiRows(payload).map(normalizeGoalApiFixture).filter(Boolean);
  const form = summarizeRecentForm(rows, `goal-api-team:${rawId}`);
  console.info(`[GOAL API] Historique équipe ${rawId} : ${form.played}/5 résultat(s) terminés exploitables.`);
  return form.played > 0 ? { ...form, source: 'GOAL API' } : null;
}

// Football-Data.org v4 : source complémentaire de calendrier et d'historique.
// Les appels sont espacés et mis en cache pour respecter le quota gratuit (10/min).
const footballDataCache = new Map();
let footballDataQueue = Promise.resolve();
let footballDataLastCallAt = 0;
const FOOTBALL_DATA_MIN_GAP_MS = 6200;
function footballDataToken() {
  return process.env.FOOTBALL_DATA_API_KEY || process.env.FOOTBALL_DATA_API_TOKEN || '';
}
async function footballDataGet(pathname, ttlMs = 6 * 60 * 60 * 1000) {
  const token = footballDataToken();
  if (!token) throw new Error('FOOTBALL_DATA_API_KEY / FOOTBALL_DATA_API_TOKEN absente');
  const cached = footballDataCache.get(pathname);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const task = async () => {
    const secondCheck = footballDataCache.get(pathname);
    if (secondCheck && secondCheck.expiresAt > Date.now()) return secondCheck.data;
    const pause = Math.max(0, FOOTBALL_DATA_MIN_GAP_MS - (Date.now() - footballDataLastCallAt));
    if (pause) await wait(pause);
    footballDataLastCallAt = Date.now();
    const response = await fetch(`https://api.football-data.org/v4${pathname}`, {
      headers: { 'X-Auth-Token': token, Accept: 'application/json', 'User-Agent': 'DICTATEUR-PRONOS/1.0' },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Football-Data.org HTTP ${response.status}${detail ? ` : ${detail.slice(0,180)}` : ''}`);
    }
    const data = await response.json();
    footballDataCache.set(pathname, { data, expiresAt: Date.now() + ttlMs });
    return data;
  };
  const pending = footballDataQueue.then(task, task);
  footballDataQueue = pending.catch(() => {});
  return pending;
}
function normalizeFootballDataMatch(match) {
  const home = match?.homeTeam, away = match?.awayTeam;
  const date = match?.utcDate;
  if (!match?.id || !home?.id || !away?.id || !home?.name || !away?.name || !date || !Number.isFinite(new Date(date).getTime())) return null;
  const statusMap = { FINISHED:'FT', IN_PLAY:'LIVE', PAUSED:'LIVE', POSTPONED:'PST', CANCELLED:'CANC', SUSPENDED:'PST', AWARDED:'FT' };
  return {
    fixture: { id:`football-data:${match.id}`, date, status:{ short:statusMap[match.status] || 'NS' } },
    teams: {
      home:{ id:`football-data-team:${home.id}`, name:home.name },
      away:{ id:`football-data-team:${away.id}`, name:away.name }
    },
    goals:{ home:match.score?.fullTime?.home ?? null, away:match.score?.fullTime?.away ?? null },
    league:{ name:match.competition?.name || 'Football-Data.org' },
    source:'Football-Data.org'
  };
}
async function getFootballDataTodayFixtures() {
  if (!footballDataToken()) return [];
  const from = doualaDate();
  const to = doualaDateOffset(3);
  const payload = await footballDataGet(`/matches?dateFrom=${from}&dateTo=${to}`, 20 * 60 * 1000);
  const rows = (Array.isArray(payload?.matches) ? payload.matches : []).map(normalizeFootballDataMatch).filter(Boolean);
  return [...new Map(rows.map(row => [String(row.fixture.id), row])).values()]
    .filter(row => new Date(row.fixture.date) > new Date() && !['FT','AET','PEN','CANC','PST'].includes(row.fixture.status.short))
    .sort((a,b) => new Date(a.fixture.date) - new Date(b.fixture.date));
}
async function getFootballDataTeamForm(teamId) {
  const rawId = String(teamId || '').startsWith('football-data-team:') ? String(teamId).slice('football-data-team:'.length) : '';
  if (!rawId || !footballDataToken()) return null;
  const payload = await footballDataGet(`/teams/${encodeURIComponent(rawId)}/matches?status=FINISHED&limit=10`, 6 * 60 * 60 * 1000);
  const rows = (Array.isArray(payload?.matches) ? payload.matches : []).map(normalizeFootballDataMatch).filter(Boolean);
  const form = summarizeRecentForm(rows, `football-data-team:${rawId}`);
  console.info(`[Football-Data.org] Historique équipe ${rawId} : ${form.played}/5 résultat(s) terminé(s) exploitables.`);
  return form.played > 0 ? { ...form, source:'Football-Data.org' } : null;
}

// Répertoire global des équipes Football-Data.org : un seul appel mis en cache
// permet de retrouver les identifiants même lorsque le calendrier vient d'ESPN.
async function getFootballDataTeamIdByName(teamName) {
  const wanted = normalizeClubName(teamName);
  if (!wanted || !footballDataToken()) return null;
  const payload = await footballDataGet('/teams?limit=500', 24 * 60 * 60 * 1000);
  const teams = Array.isArray(payload?.teams) ? payload.teams : [];
  const exactMatches = teams.filter(team => [team.name, team.shortName].some(name => name && normalizeClubName(name) === wanted));
  let match = exactMatches.length === 1 ? exactMatches[0] : null;
  if (!match && exactMatches.length === 0) {
    const fuzzyMatches = teams.filter(team => [team.name, team.shortName].some(name => name && clubNamesMatch(name, teamName)));
    if (fuzzyMatches.length === 1) match = fuzzyMatches[0];
  }
  if (!match?.id) {
    console.info(`[Football-Data.org] Aucun identifiant trouvé dans le répertoire pour ${teamName}.`);
    return null;
  }
  console.info(`[Football-Data.org] Identifiant résolu ${teamName} : ${match.id} (${match.name}).`);
  return `football-data-team:${match.id}`;
}

// Sportmonks API v3 : source complémentaire de calendrier.
// Le jeton reste côté serveur (Render) et les réponses sont mises en cache
// pour respecter la limite du forfait gratuit.
let sportmonksFixturesCache = { key: '', date: '', expires: 0, data: [] };
async function getSportmonksTodayFixtures() {
  const token = String(process.env.SPORTMONKS_API_TOKEN || '').trim();
  if (!token) return [];
  const date = doualaDate();
  if (sportmonksFixturesCache.key === token && sportmonksFixturesCache.date === date && sportmonksFixturesCache.expires > Date.now()) return sportmonksFixturesCache.data;
  const url = new URL(`https://api.sportmonks.com/v3/football/fixtures/date/${encodeURIComponent(date)}`);
  url.searchParams.set('api_token', token);
  url.searchParams.set('include', 'participants;league;state');
  url.searchParams.set('per_page', '100');
  const response = await sportmonksFetch(url, 15000);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.message || payload?.error || '';
    throw new Error(`Sportmonks HTTP ${response.status}${detail ? ` : ${String(detail).slice(0,160)}` : ''}`);
  }
  const rows = Array.isArray(payload.data) ? payload.data : (payload.data ? [payload.data] : []);
  const fixtures = rows.map(row => {
    const participants = Array.isArray(row.participants) ? row.participants : [];
    const home = participants.find(team => String(team.meta?.location || '').toLowerCase() === 'home') || participants[0];
    const away = participants.find(team => String(team.meta?.location || '').toLowerCase() === 'away') || participants.find(team => team.id !== home?.id);
    if (!home?.name || !away?.name || !row.starting_at) return null;
    return {
      fixture: { id: `sportmonks:${row.id}`, date: row.starting_at, status: { short: row.state?.short_code || 'NS' } },
      teams: { home: { id: `sportmonks-team:${home.id}`, name: home.name }, away: { id: `sportmonks-team:${away.id}`, name: away.name } },
      league: { name: row.league?.name || 'Sportmonks' }, source: 'Sportmonks'
    };
  }).filter(Boolean);
  sportmonksFixturesCache = { key: token, date, expires: Date.now() + 15 * 60 * 1000, data: fixtures };
  await pool.query(`UPDATE consensus_sources SET last_checked_at=NOW(),last_status='connected',last_message=$1,status='connected',updated_at=NOW() WHERE id='sportmonks'`, [`${fixtures.length} rencontre(s) reçue(s) pour le ${date}.`]).catch(() => {});
  await pool.query(`INSERT INTO consensus_source_checks(source_id,ok,http_status,response_count,message) VALUES('sportmonks',TRUE,$1,$2,$3)`, [response.status, fixtures.length, `Calendrier ${date}`]).catch(() => {});
  return fixtures;
}

async function runAutomaticPredictionEngine() {
  if (process.env.AUTO_PUBLISH_ENABLED === 'false') {
    autoEngineState.enabled = false;
    return { skipped: true, reason: process.env.AUTO_PUBLISH_ENABLED === 'false' ? 'Moteur désactivé' : 'Aucune source de matchs configurée' };
  }
  if (autoEngineState.running) return { skipped: true, reason: 'Analyse déjà en cours' };
  autoEngineState.running = true; autoEngineState.enabled = true; autoEngineState.lastError = null;
  let published = 0, queued = 0, analyzed = 0;
  try {
    // Nettoyage de la file historique : aucune proposition sous 55 % ne doit rester à valider.
    await pool.query(`UPDATE auto_prediction_reviews
      SET status='rejected', reviewed_at=NOW(),
          reason=CONCAT(COALESCE(reason,''), CASE WHEN COALESCE(reason,'')='' THEN '' ELSE ' ' END,
            'Rejet automatique : probabilité inférieure au seuil de 55 %.')
      WHERE status='pending' AND confidence < 55`);
    const usageAtStart = await getAutoDailyUsage();
    autoEngineState.dailyUsed = usageAtStart.used;
    autoEngineState.dailyRemaining = usageAtStart.remaining;
    const quotaReachedAtStart = usageAtStart.remaining <= 0;
    if (quotaReachedAtStart) {
      console.info(`[Pronostics][Diagnostic] Quota normal atteint (${usageAtStart.used}/${AUTO_DAILY_LIMIT}) : poursuite de la recherche, seuls les candidats à 65 % ou plus pourront être publiés.`);
    }

    let fixtures = [];
    let fixtureProvider = 'collectif';
    try {
      fixtures = await getCollectiveTodayFixtures({ includeGoalApi: true });
    } catch (error) {
      console.warn('[Moteur] Collecte collective des calendriers en erreur :', error.message);
    }
    if (!fixtures.length) console.warn('[Moteur] Aucune rencontre reçue des sources activées.');
    console.info(`[Moteur] Sources collectives : ${fixtures.length} rencontre(s) uniques ; API-Football n'est pas utilisée.`);
    const upcoming = fixtures
      .filter(x => x.fixture?.id && x.teams?.home?.name && x.teams?.away?.name && isValidTodayFixture(x.fixture.date) && !['FT','AET','PEN','CANC','PST','CST','ABD','AWD','WO','SUSP','INT'].includes(String(x.fixture.status?.short || '').toUpperCase()))
      .sort((a,b) => new Date(a.fixture.date) - new Date(b.fixture.date));
    console.info(`[Moteur] Filtrage calendrier : ${fixtures.length} rencontre(s) brutes, ${upcoming.length} rencontre(s) future(s) admissible(s).`);
    console.info('[Moteur] Vérification PostgreSQL : tickets déjà traités et analyses du jour.');
    const [pendingIds, scannedIds] = await Promise.all([
      queryWithTransientRetry(pool, "SELECT fixture_id FROM auto_prediction_reviews", [], 'lecture des dossiers en attente'),
      // Une rencontre écartée faute de statistiques n'est pas bloquée pour toute la journée :
      // elle peut être réessayée après 6 h, lorsque les caches/sources ont pu évoluer.
      queryWithTransientRetry(pool, `SELECT fixture_id, outcome, scanned_at FROM auto_engine_scans
        WHERE scan_date=$1::date
          AND (outcome <> 'insufficient_stats' OR scanned_at > NOW() - INTERVAL '6 hours')`, [doualaDate()], 'lecture des matchs déjà analysés')
    ]);
    console.info('[Moteur] Vérification PostgreSQL terminée.');
    const known = new Set(pendingIds.rows.map(x => String(x.fixture_id)));
    for (const row of scannedIds.rows) known.add(String(row.fixture_id));
    const existing = await queryWithTransientRetry(pool, 'SELECT source_fixture_id FROM tickets WHERE source_fixture_id IS NOT NULL', [], 'lecture des pronostics existants');
    for (const row of existing.rows) known.add(String(row.source_fixture_id));

    // Traces de progression : distinguer l'absence de matchs, les matchs déjà traités
    // et les rencontres réellement envoyées à l'analyse statistique.
    const unseen = upcoming.filter(x => !known.has(String(x.fixture.id)));
    const skippedKnown = Math.max(0, upcoming.length - unseen.length);
    console.info(`[Moteur] ${upcoming.length} rencontre(s) future(s) valides après filtrage ; ${skippedKnown} déjà traitée(s)/en attente ; ${unseen.length} à examiner.`);

    // Examiner légèrement plus de matchs que de places disponibles, puis ne garder
    // que les meilleurs dossiers selon l'avantage estimé face au marché bookmaker.
    const scanLimit = Math.min(AUTO_SCAN_LIMIT, unseen.length);
    const toAnalyze = unseen.slice(0, scanLimit);
    console.info(`[Moteur] Analyse lancée sur ${toAnalyze.length} rencontre(s) (limite technique : ${scanLimit}).`);
    const candidates = [];
    if (process.env.ODDFEEDS_KEY) {
      try { await preloadOddFeedsOddsForFixtures(toAnalyze); }
      catch (e) { console.warn('[OddFeeds] Préchargement des cotes du moteur classique impossible :',e.message); }
    }
    // Les flux externes sont récupérés une seule fois par cycle. Leur panne ne bloque
    // jamais le moteur et leurs avis restent séparés du calcul statistique 80/20.
    const externalOpinions = await getExternalPredictionOpinions();
    console.info(`[Avis externes] ${externalOpinions.length} avis futurs disponibles pour rapprochement.`);
    for (const item of toAnalyze) {
      analyzed++;
      const fixtureId = String(item.fixture.id);
      let homeForm = null, awayForm = null;
      try {
        [homeForm, awayForm] = await Promise.all([
          getRecentTeamForm(item.teams.home.id, item.teams.home.name, item._teamSourceIds?.home), getRecentTeamForm(item.teams.away.id, item.teams.away.name, item._teamSourceIds?.away)
        ]);
      } catch (formError) {
        console.warn(`Forme indisponible pour fixture ${fixtureId}:`, formError.message);
      }
      console.info(`[Moteur] Identifiants historiques ${fixtureId} : domicile=[${Object.keys(item._teamSourceIds?.home || {}).join(', ') || 'aucun'}] ; extérieur=[${Object.keys(item._teamSourceIds?.away || {}).join(', ') || 'aucun'}].`);
      console.info(`[Moteur] Forme ${fixtureId} : ${item.teams.home.name}=${homeForm?.played || 0}/5 (${homeForm?.source || 'aucune source'}) ; ${item.teams.away.name}=${awayForm?.played || 0}/5 (${awayForm?.source || 'aucune source'}).`);
      let rawMarkets = buildMarketCandidates(homeForm, awayForm, item.teams.home.name, item.teams.away.name);
      if (!rawMarkets.length) {
        await markAutoFixtureScanned(fixtureId, 'insufficient_stats');
        console.log(`[Moteur] Fixture ${fixtureId} écartée : historique insuffisant (5 matchs terminés minimum par équipe). Nouvelle tentative possible après 6 h.`);
        continue;
      }
      let learningContext = { home: null, away: null, markets: [] };
      try {
        learningContext = await getLearningContext(item.teams.home.name, item.teams.away.name, item.league?.name || 'Football');
        rawMarkets = applyLearningToMarkets(rawMarkets, learningContext);
      } catch (learningError) {
        console.warn(`Mémoire d’apprentissage indisponible pour fixture ${fixtureId}:`, learningError.message);
      }
      let oddsRows = [];
      if (process.env.THE_ODDS_API_KEY) {
        try { const before = oddsRows.length; const received = await getOddsApiRowsForFixture(item); oddsRows = oddsRows.concat(received); console.info(`[Cotes] Fixture ${fixtureId}: The Odds API a fourni ${oddsRows.length-before} ligne(s) de bookmaker.`); }
        catch (e) { console.warn(`[Cotes] The Odds API en erreur pour fixture ${fixtureId}:`, e.message); }
      } else console.warn('[Cotes] THE_ODDS_API_KEY absente du processus Render.');
      if (process.env.FIVEDOLLAR_API_KEY) {
        try { const before = oddsRows.length; const received = await getFiveDollarFootballRowsForFixture(item); oddsRows = oddsRows.concat(received); console.info(`[Cotes] Fixture ${fixtureId}: 5DollarFootballAPI a fourni ${oddsRows.length-before} ligne(s) de bookmaker.`); }
        catch (e) { console.warn(`[Cotes] 5DollarFootballAPI en erreur pour fixture ${fixtureId}:`, e.message); }
      }
      if (process.env.ODDFEEDS_KEY) {
        try { const before = oddsRows.length; const received = await getOddFeedsRowsForFixture(item); oddsRows = oddsRows.concat(received); console.info(`[Cotes] Fixture ${fixtureId}: OddFeeds a fourni ${oddsRows.length-before} ligne(s) de bookmaker.`); }
        catch (e) { console.warn(`[Cotes] OddFeeds en erreur pour fixture ${fixtureId}:`, e.message); }
      }
      const markets = attachOddsAndFilterMarkets(rawMarkets, oddsRows);
      console.info(`[Cotes] Fixture ${fixtureId}: ${oddsRows.length} ligne(s) reçue(s), ${markets.length} marché(s) associé(s) après rapprochement.`);
      const reliableMarkets = markets.filter(m => m.probability >= 55);
      const best = reliableMarkets.find(m => m.probability >= 55) || null;
      // Seuil strict : tout marché sous 55 % est écarté automatiquement, sans file admin.
      if (!best) {
        await markAutoFixtureScanned(fixtureId, 'below_55_rejected');
        const highest = reliableMarkets[0]?.probability;
        const highestModel = rawMarkets.reduce((value, market) => Math.max(value, Number(market.ownProbability) || 0), 0);
        console.log(`Fixture ${fixtureId} écartée : aucun marché ne satisfait simultanément les critères de cote/avantage/espérance et le seuil de 55 %. Probabilité modèle maximale avant confrontation aux cotes : ${highestModel ? highestModel.toFixed(1) + '%' : 'indisponible'} ; meilleure probabilité finale admissible : ${Number.isFinite(highest) ? highest.toFixed(1) + '%' : 'aucune'}.`);
        continue;
      }
      const describeForm = (name, form) => {
        const home = form.venue?.home || {}, away = form.venue?.away || {};
        const venueText = `domicile ${home.played || 0} match(s) (moy. ${home.avgFor ?? 'n.d.'} marqué(s), ${home.avgAgainst ?? 'n.d.'} encaissé(s)); extérieur ${away.played || 0} match(s) (moy. ${away.avgFor ?? 'n.d.'} marqué(s), ${away.avgAgainst ?? 'n.d.'} encaissé(s))`;
        const freshness = form.daysSinceLastMatch === null ? 'date du dernier match inconnue' : `dernier match il y a ${form.daysSinceLastMatch} jour(s)`;
        return `${name} : ${form.played} matchs ; bilan ${form.wins}V-${form.draws}N-${form.losses}D ; ${form.pointsPerGame ?? 'n.d.'} point/match ; différence de buts ${form.goalDifference >= 0 ? '+' : ''}${form.goalDifference} ; moyenne ${form.avgFor} but(s) marqué(s) et ${form.avgAgainst} encaissé(s) ; marque dans ${form.scoringConsistency ?? 'n.d.'}% des matchs ; variance offensive ${form.goalScoringVariance ?? 'n.d.'} ; clean sheets ${form.cleanSheets}/${form.played} (${form.cleanSheetRate ?? 'n.d.'}%) ; BTTS ${form.bothScored}/${form.played} (${form.bothScoredRate ?? 'n.d.'}%) ; over 2,5 ${form.over25}/${form.played} (${form.over25Rate ?? 'n.d.'}%) ; ${venueText} ; ${freshness} ; série ${form.sequence.join('-') || 'n.d.'} ; source ${form.source || 'non précisée'} ; ${form.comparisonNote || 'comparaison multi-source non disponible'} ; sources comparées ${(form.sourcesCompared || []).join(', ') || 'n.d.'}.`;
      };
      const formNote = `Indicateurs calculés sur les cinq dernières rencontres terminées disponibles. ${describeForm(item.teams.home.name, homeForm)} ${describeForm(item.teams.away.name, awayForm)} Match : ${(item._sources || [item.source || 'source inconnue']).join(', ')}. Ces indicateurs sont dérivés des scores observés ; ils ne constituent pas des xG ni des statistiques de tirs.`;
      const marketSummary = reliableMarkets.slice(0,3).map(m => `${m.label}: ${m.probability.toFixed(1)}%, cote ${m.odds.toFixed(2)}, probabilité bookmaker ${m.oddsProbability.toFixed(1)}%, avantage ${m.edge.toFixed(1)} points`).join(' • ');
      const modelDetail = buildIndependentModel(homeForm, awayForm);
      const analysis = `SÉLECTION DU MOTEUR • Marché retenu : ${best.label}. Probabilité estimée : ${best.probability.toFixed(1)}%. Cote vérifiée : ${best.odds.toFixed(2)} chez ${best.bookmaker}. Avantage estimé face à la probabilité bookmaker : ${best.edge.toFixed(1)} points ; espérance théorique : ${(best.expectedValue*100).toFixed(1)}% par unité. Calcul : 80% modèle indépendant de Poisson et 20% probabilité bookmaker normalisée. Les moyennes de buts sont ramenées prudemment vers une moyenne générale afin de limiter les excès dus aux petits échantillons ; cinq matchs récents terminés au minimum sont exigés pour chaque équipe. ${formNote} Indication du modèle : buts attendus calculés par le modèle de Poisson — domicile ${modelDetail?.expectedGoalsHome?.toFixed(2) ?? 'n.d.'}, extérieur ${modelDetail?.expectedGoalsAway?.toFixed(2) ?? 'n.d.'} ; ce ne sont pas des xG issus des tirs. Autres marchés admissibles examinés : ${marketSummary}. Apprentissage : ajustements prudents uniquement à partir de résultats réellement réglés. Ces probabilités sont des estimations, pas des garanties.`;
      const externalAdvice = getExternalOpinionForFixture(externalOpinions, item);
      const externalNote = externalAdvice.length ? ` AVIS EXTERNES CONSULTATIFS (non intégrés au calcul des probabilités) : ${externalAdvice.map(row => {
        const pickLabel = row.pick === 'home' ? `victoire ${row.home}` : row.pick === 'away' ? `victoire ${row.away}` : row.pick === 'draw' ? 'match nul' : 'avis 1X2 non précisé';
        const probabilityText = row.probabilities ? ` ; probabilités ${Math.round(row.probabilities.home*100)}% / ${Math.round(row.probabilities.draw*100)}% / ${Math.round(row.probabilities.away*100)}%` : '';
        return `${row.source} : ${pickLabel}${probabilityText}`;
      }).join(' | ')}. Attribution : The Open Model (https://theopenmodel.com/data/), CC BY 4.0. Cet avis est une référence consultative, pas une preuve ni une recommandation à copier.` : '';
      candidates.push({ item, fixtureId, best, analysis: analysis + externalNote, markets: [best], externalAdvice });
      if (externalAdvice.length) console.info(`[Avis externes][Rapprochement] ${fixtureId} ${item.teams.home.name} - ${item.teams.away.name}: ${externalAdvice.map(x=>x.source).join(', ')} ; aucun effet sur la probabilité calculée.`);
    }

    candidates.sort((a,b) => b.best.edge - a.best.edge || b.best.probability - a.best.probability || new Date(a.item.fixture.date)-new Date(b.item.fixture.date));
    // Contrôle Gemini obligatoire pour TOUS les pronostics classiques et VIP.
    // L'IA peut refuser un dossier, mais ne peut jamais modifier les chiffres calculés.
    const dateValidCandidates = candidates.filter(c => isValidTodayFixture(c.item.fixture.date));
    // Diagnostic individuel : rendre visible la raison exacte pour laquelle chaque
    // candidat entre ou non dans le contrôle Gemini, sans modifier les seuils.
    for (const candidate of candidates) {
      const b = candidate.best || {};
      const probability = Number(b.probability);
      const modelProbability = Number(b.ownProbability);
      const bookmakerProbability = Number(b.oddsProbability);
      const dateValid = isValidTodayFixture(candidate.item.fixture.date);
      const quotaEligible = quotaReachedAtStart ? probability >= 65 : dateValid;
      const reasons = [];
      if (!dateValid) reasons.push('date hors du jour admissible');
      if (!Number.isFinite(probability) || probability < 55) reasons.push('probabilité finale inférieure à 55 %');
      if (quotaReachedAtStart && Number.isFinite(probability) && probability < 65) reasons.push('quota quotidien 5/5 : seuil exceptionnel de 65 % non atteint');
      console.info(`[Moteur][Candidat] ${candidate.fixtureId} | ${candidate.item.teams.home.name} - ${candidate.item.teams.away.name} | marché=${b.label || b.market || 'indisponible'} | finale=${Number.isFinite(probability) ? probability.toFixed(1)+'%' : 'n.d.'} | modèle=${Number.isFinite(modelProbability) ? modelProbability.toFixed(1)+'%' : 'n.d.'} | bookmaker=${Number.isFinite(bookmakerProbability) ? bookmakerProbability.toFixed(1)+'%' : 'n.d.'} | cote=${Number.isFinite(Number(b.odds)) ? Number(b.odds).toFixed(2) : 'n.d.'} | avantage=${Number.isFinite(Number(b.edge)) ? Number(b.edge).toFixed(1)+' pts' : 'n.d.'} | espérance=${Number.isFinite(Number(b.expectedValue)) ? (Number(b.expectedValue)*100).toFixed(1)+'%' : 'n.d.'} | quota=${quotaReachedAtStart ? 'atteint' : 'places restantes '+usageAtStart.remaining} | décision=${dateValid && quotaEligible ? 'transmission Gemini' : 'écarté'}${reasons.length ? ' | motif='+reasons.join('; ') : ''}`);
    }
    const invalidDateCount = candidates.length - dateValidCandidates.length;
    if (invalidDateCount) console.info(`[Moteur][Diagnostic] ${invalidDateCount} candidat(s) écarté(s) pour date non admissible.`);
    // Une fois le quota quotidien normal atteint, on continue la recherche :
    // seuls les matchs dont la probabilité statistique atteint 65 % sont éligibles.
    const quotaEligibleCandidates = quotaReachedAtStart
      ? dateValidCandidates.filter(c => Number(c.best.probability) >= 65)
      : dateValidCandidates.slice(0, usageAtStart.remaining);
    if (!quotaReachedAtStart && dateValidCandidates.length > quotaEligibleCandidates.length) {
      console.info(`[Moteur][Diagnostic] ${dateValidCandidates.length - quotaEligibleCandidates.length} candidat(s) non transmis : nombre de places restantes limité à ${usageAtStart.remaining}.`);
    }
    const reviewBatch = quotaEligibleCandidates;
    console.info(`[Moteur] Analyse statistique terminée : ${candidates.length} candidat(s) ; ${reviewBatch.length} transmis au contrôle Gemini ; ${dateValidCandidates.length} date(s) valide(s).`);
    if (!reviewBatch.length && candidates.length) {
      console.info(quotaReachedAtStart
        ? '[Moteur][Diagnostic] Gemini non appelé : aucun candidat n’atteint 65 % alors que le quota quotidien est déjà à 5/5.'
        : '[Moteur][Diagnostic] Gemini non appelé : aucun candidat ne reste admissible après les filtres de date et de quota.');
    }
    let aiRejected = [];
    if (reviewBatch.length) {
      try { aiRejected = await reviewStandardPredictionCandidatesWithGemini(reviewBatch); }
      catch (aiError) { console.error(`[Moteur][Sécurité] Contrôle Gemini indisponible ou invalide : aucun candidat ne sera publié. ${aiError.message}`); throw aiError; }
    }
    console.info(`[Moteur] Contrôle Gemini terminé : ${aiRejected.length} refus ; ${reviewBatch.length - aiRejected.length} candidat(s) approuvé(s).`);
    const rejectedIds = new Set(aiRejected.map(x => String(x.fixture_id)));
    for (const rejected of aiRejected) {
      const candidate = reviewBatch.find(c => String(c.fixtureId) === String(rejected.fixture_id));
      if (candidate) await markAutoFixtureScanned(candidate.fixtureId, 'ai_rejected');
      console.warn(`[Moteur] Candidat écarté par Gemini ${rejected.fixture_id}: ${rejected.reason}`);
    }
    const approved = reviewBatch.filter(c => !rejectedIds.has(String(c.fixtureId)));
    const selected = approved;
    console.info(`[Moteur] Début publication : ${selected.length} candidat(s) approuvé(s) ; quota utilisé au départ ${usageAtStart.used}/${AUTO_DAILY_LIMIT}.`);
    for (const candidate of selected) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(58492023)');
        const currentUsage = await getAutoDailyUsage(client);
        const { item, fixtureId, best, analysis } = candidate;
        // Après 5/5, seuls les candidats à 65 % ou plus bénéficient de la dérogation.
        if (!currentUsage.remaining && Number(best.probability) < 65) {
          await client.query('ROLLBACK');
          continue;
        }
        if (!isValidTodayFixture(item.fixture.date)) {
          await client.query('ROLLBACK');
          console.warn(`[Moteur] Publication bloquée : date de coup d'envoi hors du jour Africa/Douala (${item.fixture.date}).`);
          continue;
        }
        const premium = Number(best.probability) >= 70;
        const aiNote = 'Contrôle Gemini effectué après validation statistique : dossier jugé cohérent. Gemini n’a modifié aucune cote ni probabilité.';
        const inserted = await client.query(`INSERT INTO tickets
          (home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status,result_status,sport,source_fixture_id,confidence,markets)
          VALUES($1,$2,$3,$4,$5,$6,$7,FALSE,'published','pending','football',$8,$9,$10::jsonb)
          ON CONFLICT DO NOTHING RETURNING id`,
          [item.teams.home.name,item.teams.away.name,item.league?.name||'Football',item.fixture.date,
           `${best.label} (${best.probability.toFixed(1)}%)`,`${analysis} ${aiNote}`,premium,fixtureId,best.probability,JSON.stringify([best])]);
        if (inserted.rowCount) { published++; console.info(`[Moteur] Pronostic publié : ${fixtureId} — ${best.label} (${best.probability.toFixed(1)} %).`); }
        else console.info(`[Moteur] Publication ignorée : ${fixtureId} déjà présent (doublon).`);
        await client.query(`INSERT INTO auto_engine_scans(fixture_id,scan_date,outcome) VALUES($1,$2,$3) ON CONFLICT(fixture_id,scan_date) DO UPDATE SET outcome=EXCLUDED.outcome,scanned_at=NOW()`, [String(fixtureId), doualaDate(), inserted.rowCount ? 'published' : 'duplicate']);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(()=>{});
        throw e;
      } finally { client.release(); }
    }
    // Les dossiers approuvés mais au-delà du quota restent réessayables au prochain cycle.

    console.info(`[Moteur] Fin de boucle de publication : ${published} publié(s), ${queued} en attente, ${analyzed} analysé(s).`);
    const finalUsage = await getAutoDailyUsage();
    autoEngineState.dailyUsed = finalUsage.used;
    autoEngineState.dailyRemaining = finalUsage.remaining;
    autoEngineState.lastRun = new Date().toISOString();
    autoEngineState.published = published; autoEngineState.queued = queued; autoEngineState.analyzed = analyzed;
    autoEngineState.lastMessage = quotaReachedAtStart
      ? `${finalUsage.used}/${AUTO_DAILY_LIMIT} quota normal atteint ; recherche poursuivie, ${published} pronostic(s) exceptionnel(s) publié(s) avec une probabilité d'au moins 65 %.`
      : `${finalUsage.used}/${AUTO_DAILY_LIMIT} pronostics utilisés aujourd’hui.`;
    return { ok:true, analyzed, published, queued, totalUpcoming:upcoming.length, dailyUsed:finalUsage.used, dailyRemaining:finalUsage.remaining };
  } catch (error) {
    autoEngineState.lastError=error.message; console.error('Moteur de pronostics automatique :',error.message);
    return {ok:false,error:error.message,published,queued};
  } finally { autoEngineState.running=false; }
}
app.get('/api/admin/learning' , admin, async (req,res)=>{
  try {
    const [summary, markets, teams, recent] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS predictions, COUNT(*) FILTER(WHERE outcome='won')::int AS wins,
        COUNT(*) FILTER(WHERE outcome='lost')::int AS losses,
        ROUND(100.0*COUNT(*) FILTER(WHERE outcome='won')/NULLIF(COUNT(*),0),1) AS hit_rate
        FROM learning_predictions`),
      pool.query(`SELECT league,market,predictions,wins,ROUND(100.0*wins/NULLIF(predictions,0),1) AS hit_rate
        FROM market_learning_stats ORDER BY predictions DESC,league LIMIT 30`),
      pool.query(`SELECT team_name,league,played,wins,draws,losses,goals_for,goals_against,
        ROUND(100.0*wins/NULLIF(played,0),1) AS win_rate FROM team_learning_profiles
        ORDER BY updated_at DESC LIMIT 30`),
      pool.query(`SELECT home,away,league,market,confidence,odds,outcome,home_goals,away_goals,learned_at
        FROM learning_predictions ORDER BY learned_at DESC LIMIT 20`)
    ]);
    res.json({summary:summary.rows[0],markets:markets.rows,teams:teams.rows,recent:recent.rows});
  } catch(error) { console.error('Tableau apprentissage:',error); res.status(500).json({error:'Impossible de charger la mémoire du moteur.'}); }
});
// CONSENSUS INTELLIGENCE — première connexion statistique FootyStats.
// La clé de test officielle est utilisée tant qu'aucune clé personnelle n'est configurée.
app.get('/api/admin/consensus', admin, async (req,res) => {
  try {
    const [sources, checks] = await Promise.all([
      pool.query(`SELECT id,name,source_type,status,enabled,last_checked_at,last_status,last_message FROM consensus_sources ORDER BY name`),
      pool.query(`SELECT source_id,ok,http_status,response_count,message,checked_at FROM consensus_source_checks ORDER BY checked_at DESC LIMIT 12`)
    ]);
    res.json({sources:sources.rows,checks:checks.rows,footystatsKeyMode:process.env.FOOTYSTATS_API_KEY?'personal':'example'});
  } catch(e) { console.error('Consensus status:',e); res.status(500).json({error:'Impossible de charger les sources du consensus.'}); }
});
// Import contrôlé : catalogue d'abord, puis une saison choisie par l'administrateur.
async function fetchFootyStats(endpoint, params = {}) {
  const key = String(process.env.FOOTYSTATS_API_KEY || 'example').trim();
  const url = new URL(`https://api.football-data-api.com/${endpoint}`);
  url.searchParams.set('key', key);
  for (const [k,v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const response = await fetch(url, {headers:{Accept:'application/json'}, signal:AbortSignal.timeout(20000)});
  const raw = await response.text();
  let payload; try { payload = JSON.parse(raw); } catch { throw new Error(`Réponse ${endpoint} non JSON (HTTP ${response.status}).`); }
  if (!response.ok || payload?.success === false || payload?.error) throw new Error(String(payload?.message || payload?.error || `Erreur API ${response.status}`).slice(0,220));
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.data?.leagues) ? payload.data.leagues : Array.isArray(payload?.data?.teams) ? payload.data.teams : Array.isArray(payload?.data?.matches) ? payload.data.matches : [];
  return {rows,payload,httpStatus:response.status};
}
function fsValue(obj, keys, fallback='') { for (const k of keys) if (obj?.[k] !== undefined && obj?.[k] !== null) return String(obj[k]); return fallback; }
app.get('/api/admin/consensus/footystats/catalog', admin, async (req,res) => {
  try {
    const r = await pool.query(`SELECT league_id,season_id,league_name,country,season_name,imported_at FROM consensus_footystats_leagues ORDER BY league_name,season_name LIMIT 2500`);
    const counts = await pool.query(`SELECT (SELECT COUNT(*) FROM consensus_footystats_teams)::int AS teams,(SELECT COUNT(*) FROM consensus_footystats_matches)::int AS matches`);
    res.json({leagues:r.rows,counts:counts.rows[0]});
  } catch(e) { console.error('Catalogue FootyStats:',e); res.status(500).json({error:'Impossible de charger le catalogue FootyStats.'}); }
});
app.post('/api/admin/consensus/footystats/import-catalog', admin, async (req,res) => {
  const startedAt = Date.now();
  try {
    const {rows,httpStatus}=await fetchFootyStats('league-list');
    if (!rows.length) return res.status(502).json({error:'FootyStats a répondu, mais aucune ligue exploitable n’a été trouvée.'});

    // Préparer toutes les saisons en mémoire puis les enregistrer par lots,
    // au lieu d'exécuter une requête SQL séquentielle pour chaque saison.
    const records=[];
    for (const x of rows) {
      const leagueId=fsValue(x,['league_id','competition_id','comp_master_id','id']) || fsValue(x,['league_name','name']);
      const seasonRows=Array.isArray(x.season)?x.season:(x.season&&typeof x.season==='object'?[x.season]:[]);
      for (const season of seasonRows) {
        const seasonId=fsValue(season,['id','season_id','seasonID']) || fsValue(x,['season_id','seasonID','id_season']);
        if (!leagueId || !seasonId) continue;
        records.push({
          league_id:leagueId,
          season_id:seasonId,
          league_name:fsValue(x,['name','league_name','competition_name']),
          country:fsValue(x,['country','country_name']),
          season_name:fsValue(season,['year','name','season_name']) || fsValue(x,['year','season_name']),
          raw_data:{league:x,season}
        });
      }
    }
    if (!records.length) {
      return res.status(502).json({error:`${rows.length} ligue(s) reçue(s), mais aucune saison avec identifiant exploitable. Le catalogue n’a pas été modifié.`});
    }

    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      // Une seule requête d'upsert pour tout le catalogue : évite les milliers
      // d'allers-retours PostgreSQL qui bloquaient l'import sur Render.
      await client.query(`
        INSERT INTO consensus_footystats_leagues
          (league_id,season_id,league_name,country,season_name,raw_data,imported_at)
        SELECT x.league_id,x.season_id,x.league_name,x.country,x.season_name,x.raw_data,NOW()
        FROM jsonb_to_recordset($1::jsonb) AS x(
          league_id TEXT, season_id TEXT, league_name TEXT, country TEXT,
          season_name TEXT, raw_data JSONB
        )
        ON CONFLICT(league_id,season_id) DO UPDATE SET
          league_name=EXCLUDED.league_name,
          country=EXCLUDED.country,
          season_name=EXCLUDED.season_name,
          raw_data=EXCLUDED.raw_data,
          imported_at=NOW()
      `,[JSON.stringify(records)]);
      await client.query('COMMIT');
    } catch(e) {
      await client.query('ROLLBACK');
      throw e;
    } finally { client.release(); }

    const elapsedMs=Date.now()-startedAt;
    await pool.query(
      `INSERT INTO consensus_source_checks(source_id,ok,http_status,response_count,message) VALUES('footystats',TRUE,$1,$2,$3)`,
      [httpStatus,records.length,`${records.length} ligue(s)/saison(s) importée(s) en ${elapsedMs} ms.`]
    );
    res.json({ok:true,received:rows.length,imported:records.length,elapsedMs,message:`Import terminé : ${records.length} ligue(s)/saison(s) enregistrée(s).`});
  } catch(e) {
    console.error('Import catalogue FootyStats:',e);
    res.status(502).json({error:String(e.message||e).slice(0,240)});
  }
});
app.post('/api/admin/consensus/footystats/import-season', admin, async (req,res) => {
  const seasonId=String(req.body.season_id||'').trim();
  if (!/^\d{1,12}$/.test(seasonId)) return res.status(400).json({error:'Identifiant de saison invalide.'});
  try {
    const [teams,matches]=await Promise.all([
      fetchFootyStats('league-teams',{season_id:seasonId,include:'stats'}),
      fetchFootyStats('league-matches',{season_id:seasonId,max_per_page:600})
    ]);
    if (!teams.rows.length && !matches.rows.length) return res.status(502).json({error:'Aucune équipe ni aucun match retourné pour cette saison. Vérifie son identifiant et les droits de ta clé API.'});
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      for (const t of teams.rows) {
        const id=fsValue(t,['id','team_id','teamID','id_team'],fsValue(t,['name','cleanName'],'unknown'));
        await client.query(`INSERT INTO consensus_footystats_teams(season_id,team_id,team_name,raw_data,imported_at) VALUES($1,$2,$3,$4::jsonb,NOW()) ON CONFLICT(season_id,team_id) DO UPDATE SET team_name=EXCLUDED.team_name,raw_data=EXCLUDED.raw_data,imported_at=NOW()`,[seasonId,id,fsValue(t,['name','team_name','cleanName']),JSON.stringify(t)]);
      }
      for (const m of matches.rows) {
        const id=fsValue(m,['id','match_id','fixture_id']); if(!id) continue;
        const ts=Number(m.date_unix||m.timestamp||0); const date=ts>0?new Date(ts*1000):null;
        await client.query(`INSERT INTO consensus_footystats_matches(season_id,match_id,match_date,home_name,away_name,match_status,raw_data,imported_at)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,NOW()) ON CONFLICT(season_id,match_id) DO UPDATE SET match_date=EXCLUDED.match_date,home_name=EXCLUDED.home_name,away_name=EXCLUDED.away_name,match_status=EXCLUDED.match_status,raw_data=EXCLUDED.raw_data,imported_at=NOW()`,
          [seasonId,id,date,fsValue(m,['home_name','homeTeam','home']),fsValue(m,['away_name','awayTeam','away']),fsValue(m,['status','match_status']),JSON.stringify(m)]);
      }
      await client.query('COMMIT');
    } catch(e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    await pool.query(`INSERT INTO consensus_source_checks(source_id,ok,response_count,message) VALUES('footystats',TRUE,$1,$2)`,[teams.rows.length+matches.rows.length,`Saison ${seasonId} : ${teams.rows.length} équipe(s), ${matches.rows.length} match(s) reçus.`]);
    res.json({ok:true,seasonId,teams:teams.rows.length,matches:matches.rows.length,message:`Import terminé : ${teams.rows.length} équipe(s) et ${matches.rows.length} match(s). Les données restent isolées du moteur de publication.`});
  } catch(e) { console.error('Import saison FootyStats:',e); res.status(502).json({error:String(e.message||e).slice(0,240)}); }
});
app.post('/api/admin/consensus/footystats/test', admin, async (req,res) => {
  const key = String(process.env.FOOTYSTATS_API_KEY || 'example').trim();
  const url = `https://api.football-data-api.com/league-list?key=${encodeURIComponent(key)}`;
  const started = Date.now();
  try {
    const response = await fetch(url, {headers:{'Accept':'application/json'},signal:AbortSignal.timeout(15000)});
    const raw = await response.text();
    let payload; try { payload = JSON.parse(raw); } catch { payload = null; }
    const apiOk = response.ok && !!payload && (payload.success !== false) && !payload.error;
    const data = Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload?.data?.leagues) ? payload.data.leagues : []);
    const message = apiOk
      ? `Réponse API reçue en ${Date.now()-started} ms. ${data.length ? data.length+' entrée(s) de ligue détectée(s).' : 'Réponse valide ; le format détaillé sera confirmé avant import.'}`
      : `Réponse API non validée (HTTP ${response.status}). ${String(payload?.message || payload?.error || raw || 'Réponse vide').slice(0,220)}`;
    await pool.query(`INSERT INTO consensus_source_checks(source_id,ok,http_status,response_count,message) VALUES('footystats',$1,$2,$3,$4)`,[apiOk,response.status,data.length,message]);
    await pool.query(`UPDATE consensus_sources SET last_checked_at=NOW(),last_status=$1,last_message=$2,status=$3,updated_at=NOW() WHERE id='footystats'`,[apiOk?'connected':'error',message,apiOk?'connected':'prepared']);
    if (!apiOk) return res.status(502).json({ok:false,message,keyMode:key==='example'?'example':'personal',httpStatus:response.status});
    res.json({ok:true,message,keyMode:key==='example'?'example':'personal',httpStatus:response.status,elapsedMs:Date.now()-started,leagueCount:data.length,imported:false});
  } catch(e) {
    const message = `Connexion impossible : ${String(e.message||e).slice(0,180)}`;
    await pool.query(`INSERT INTO consensus_source_checks(source_id,ok,message) VALUES('footystats',FALSE,$1)`,[message]).catch(()=>{});
    await pool.query(`UPDATE consensus_sources SET last_checked_at=NOW(),last_status='error',last_message=$1,updated_at=NOW() WHERE id='footystats'`,[message]).catch(()=>{});
    res.status(502).json({ok:false,message,keyMode:key==='example'?'example':'personal'});
  }
});

app.post('/api/admin/openfootball/sync', admin, async (req,res) => {
  try {
    const result = await syncOpenFootballData(true);
    res.status(result.ok ? 200 : 502).json(result);
  } catch (error) {
    const message = String(error.message || error).slice(0,220);
    await pool.query(`UPDATE consensus_sources SET last_checked_at=NOW(),last_status='error',last_message=$1,status='error',updated_at=NOW() WHERE id='openfootball'`,[message]).catch(()=>{});
    await pool.query(`INSERT INTO consensus_source_checks(source_id,ok,message) VALUES('openfootball',FALSE,$1)`,[message]).catch(()=>{});
    res.status(502).json({ok:false,message});
  }
});

app.get('/api/tennis', async (req,res) => {
  try {
    const latest = await pool.query(`SELECT candidates,diagnostics,created_at FROM tennis_engine_runs ORDER BY id DESC LIMIT 1`);
    const counts = await pool.query(`SELECT COUNT(*)::int AS total FROM tennis_match_history`);
    const row = latest.rows[0] || {};
    const diagnostics = row.diagnostics && typeof row.diagnostics === 'object' ? row.diagnostics : {};
    const scheduled = Array.isArray(diagnostics.upcomingFixtures) ? diagnostics.upcomingFixtures : [];
    // Endpoint public informatif : uniquement les rencontres du jour à Douala,
    // même si les joueurs ne sont pas encore tous vérifiés pour produire un pronostic.
    // Aucune probabilité, sélection ou donnée interne n'est exposée.
    const todayDouala = doualaDate();
    const matches = scheduled.filter(x => x && x.date && new Date(x.date).getTime() > Date.now() && doualaDateFor(x.date) === todayDouala)
      .map(x => ({tour: x.tour === 'WTA' ? 'WTA' : 'ATP', league: String(x.league || '').slice(0,100), playerA: String(x.playerA || '').slice(0,100), playerB: String(x.playerB || '').slice(0,100), kickoff: x.date, surface: ['hard','clay','grass'].includes(String(x.surface||'').toLowerCase()) ? String(x.surface).toLowerCase() : 'non confirmée', status:'programmé'}))
      .filter(x => x.playerA && x.playerB).slice(0,30);
    res.set('Cache-Control','public, max-age=60');
    res.json({ok:true,state:{running:tennisEngineState.running,lastRun:row.created_at || tennisEngineState.lastRun},historyRows:Number(counts.rows[0]?.total||0),byTour:{ATP:matches.filter(x=>x.tour==='ATP').length,WTA:matches.filter(x=>x.tour==='WTA').length},matches,publicationEnabled:tennisAutoPublishReady(),message:tennisAutoPublishReady()?'Calendrier du jour (Africa/Douala) ; publication automatique protégée par seuil 65 %, cotes et Gemini.':'Calendrier du jour (Africa/Douala) ; publication automatique en attente des clés API requises.'});
  } catch(e) { console.error('[Tennis] Endpoint public indisponible:',e.message); res.status(500).json({error:'Rubrique Tennis temporairement indisponible.'}); }
});

app.get('/api/admin/tennis-engine', admin, async (req,res) => {
  try {
    const [history,latest,profiles]=await Promise.all([
      pool.query(`SELECT tour,COUNT(*)::int AS matches,COUNT(DISTINCT player_a)+COUNT(DISTINCT player_b) AS player_entries,MAX(match_date) AS latest_match FROM tennis_match_history WHERE match_date>=NOW()-INTERVAL '120 days' GROUP BY tour ORDER BY tour`),
      pool.query(`SELECT id,run_date,history_imported,upcoming_count,candidates,diagnostics,created_at FROM tennis_engine_runs ORDER BY id DESC LIMIT 1`),
      pool.query(`SELECT tour,player_name,matches_120,wins_120,losses_120,last10,surface_stats,elo,surface_elo,last_match,matches_last7 FROM (SELECT p.*,ROW_NUMBER() OVER(PARTITION BY p.tour ORDER BY p.elo DESC) AS rn FROM tennis_player_profiles p WHERE EXISTS (SELECT 1 FROM tennis_external_player_checks v WHERE LOWER(v.player_name)=LOWER(p.player_name) AND v.checked_at>NOW()-INTERVAL '30 days' AND v.response_status='verified' AND v.verified_tour=p.tour)) ranked WHERE rn<=20 ORDER BY tour,elo DESC`)
    ]);
    res.json({state:{...tennisEngineState,publicationEnabled:tennisAutoPublishReady()},history:history.rows,playerProfiles:profiles.rows,lastRun:latest.rows[0]||null,source:'ESPN fixtures and history + Live Tennis API player identity verification',publicationEnabled:tennisAutoPublishReady(),requirements:{liveTennisApi:!!process.env.LIVE_TENNIS_API_KEY,oddsApi:!!process.env.THE_ODDS_API_KEY,gemini:!!process.env.GEMINI_API_KEY,globalPublishing:process.env.AUTO_PUBLISH_ENABLED!=='false',analysisEnabled:process.env.TENNIS_AUTO_ANALYSIS_ENABLED!=='false'}});
  } catch(e) { console.error('[Tennis] Statut indisponible:',e.message); res.status(500).json({error:'Impossible de charger le statut du moteur tennis.'}); }
});
app.post('/api/admin/tennis-engine/analyze', admin, async (req,res) => {
  if(tennisEngineState.running) return res.status(202).json({ok:true,started:false,running:true,message:'Une analyse tennis est déjà en cours.'});
  // L'analyse récupère plusieurs mois de données ESPN et peut dépasser le délai HTTP
  // de Render. On la lance en arrière-plan et on répond immédiatement au navigateur.
  const job = runTennisIntelligenceAnalysis();
  job.catch(e => console.error('[Tennis] Analyse en arrière-plan impossible:', String(e.message||e)));
  return res.status(202).json({ok:true,started:true,running:true,message:'Analyse tennis lancée en arrière-plan.'});
});

app.get('/api/admin/auto-engine', admin, async (req,res) => {
  try {
    const [counts, daily] = await Promise.all([
      pool.query("SELECT COUNT(*) FILTER(WHERE status='pending')::int AS pending, COUNT(*) FILTER(WHERE status='approved')::int AS approved, COUNT(*) FILTER(WHERE status='rejected')::int AS rejected FROM auto_prediction_reviews"),
      getAutoDailyUsage()
    ]);
    const openFootballStatus = await pool.query(`SELECT status,last_status,last_message,last_checked_at FROM consensus_sources WHERE id='openfootball'`).catch(()=>({rows:[]}));
    const openFootballRow = openFootballStatus.rows[0] || {};
    const providers = [
      { id:'openLigaDB', name:'OpenLigaDB', configured:process.env.OPENLIGADB_ENABLED === 'true', roles:['fixtures','results','recent form'], engineUse:'secours intégré ; accès commercial à confirmer auprès du fournisseur' },
      { id:'sportScore', name:'SportScore', configured:process.env.SPORTSCORE_ENABLED === 'true', roles:['fixtures','live scores','recent form','standings','player stats'], engineUse:'secours intégré ; attribution visible Powered by SportScore requise', lastSuccess:sportScoreHealth.lastSuccess, lastError:sportScoreHealth.lastError },
      { id:'espn', name:'ESPN public scoreboard', configured:true, roles:['fixtures','scores'], engineUse:'secours gratuit pour les rencontres ; statistiques de forme et cotes à vérifier séparément' },
      { id:'theSportsDb', name:'TheSportsDB', configured:true, roles:['fixtures','scores'], engineUse:'secours gratuit de calendrier ; disponibilité et couverture à vérifier ; ne fournit pas les cotes nécessaires' },
      { id:'openFootball', name:'OpenFootball (CC0)', configured:openFootballRow.last_status === 'connected', roles:['historical fixtures','historical results','recent form'], engineUse:'résultats historiques CC0 importés dans PostgreSQL et confrontés aux autres historiques ; aucune clé API requise', lastSuccess:openFootballRow.last_status === 'connected' ? openFootballRow.last_checked_at : null, lastError:openFootballRow.last_status === 'error' ? openFootballRow.last_message : null },
      { id:'footballData', name:'Football-Data.org', configured:!!(process.env.FOOTBALL_DATA_API_KEY || process.env.FOOTBALL_DATA_API_TOKEN), roles:['fixtures','results'], engineUse:'calendrier et historique d’équipe confrontés aux autres sources ; pas de cotes fournies' },
      { id:'footyStats', name:'FootyStats', configured:!!process.env.FOOTYSTATS_API_KEY, roles:['statistics'], engineUse:'historique local importé confronté au modèle lorsque cinq résultats terminés sont disponibles' },
      { id:'sportmonks', name:'Sportmonks', configured:!!process.env.SPORTMONKS_API_TOKEN, roles:['fixtures','league metadata'], engineUse:'calendrier et historique d’équipe ; résultats confrontés aux autres fournisseurs disponibles' },
      { id:'oddsApi', name:'The Odds API', configured:!!process.env.THE_ODDS_API_KEY, roles:['odds'], engineUse:'source de cotes actuelle ; récupération groupée par championnat avec cache pour économiser le quota' },
      { id:'fiveDollarOdds', name:'5DollarFootballAPI', configured:!!(process.env.FIVEDOLLAR_API_KEY && process.env.FIVEDOLLAR_ATTRIBUTION_CONFIRMED === 'true'), roles:['odds'], engineUse:'cotes Bet365 complémentaires ; couverture Free limitée aux cinq grands championnats, cache par rencontre et protection 60 requêtes/heure + 20/minute' },
      { id:'oddFeeds', name:'OddFeeds', configured:!!process.env.ODDFEEDS_KEY, roles:['odds'], engineUse:'agrégation multi-bookmakers ; offre Free 1 000 requêtes/mois et 10/minute ; cotes 1X2 pré-match, cache et rapprochement strict des équipes et horaires' }
    ];
    res.json({...autoEngineState,dailyUsed:daily.used,dailyRemaining:daily.remaining,dailyLimit:AUTO_DAILY_LIMIT,enabled:process.env.AUTO_PUBLISH_ENABLED!=='false',keyConfigured:false,oddsApiConfigured:!!process.env.THE_ODDS_API_KEY,oddsSources:[...(process.env.THE_ODDS_API_KEY?['The Odds API']:[]),...(process.env.FIVEDOLLAR_API_KEY && process.env.FIVEDOLLAR_ATTRIBUTION_CONFIRMED === 'true'?['5DollarFootballAPI']:[]),...(process.env.ODDFEEDS_KEY?['OddFeeds']:[])],providers,oddsApiMonthlyBudget:THE_ODDS_API_MONTHLY_BUDGET,sports:['football'],intervalHours:6,maxAnalysesPerRun:AUTO_SCAN_LIMIT,review:counts.rows[0]});
  } catch(e){res.status(500).json({error:'Impossible de charger le statut du moteur.'});}
});
app.get('/api/admin/auto-engine/review', admin, async (req,res)=>{
  try{const r=await pool.query("SELECT * FROM auto_prediction_reviews WHERE status='pending' AND (kickoff IS NULL OR kickoff > NOW()) ORDER BY kickoff ASC NULLS LAST, created_at ASC LIMIT 15");res.json({reviews:r.rows});}
  catch(e){console.error(e);res.status(500).json({error:'Impossible de charger les pronostics à valider.'});}
});
app.post('/api/admin/auto-engine/review/:id/approve', admin, async (req,res)=>{
  const client=await pool.connect();
  try{
    const id=Number(req.params.id), prediction=String(req.body.prediction||'').trim().slice(0,300);
    if(!prediction)return res.status(400).json({error:'Saisissez ou confirmez un pronostic avant de publier.'});
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(58492023)');
    const found=await client.query("SELECT * FROM auto_prediction_reviews WHERE id=$1 AND status='pending' FOR UPDATE",[id]);
    if(!found.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Ce pronostic est déjà traité ou introuvable.'});}
    const v=found.rows[0];
    if (v.kickoff && new Date(v.kickoff).getTime() <= Date.now()) {
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Le match a déjà commencé ou est terminé. Cette proposition ne peut plus être publiée.'});
    }
    const today = doualaDate();
    const usage = await client.query(`SELECT
      (SELECT COUNT(*)::int FROM tickets WHERE source_fixture_id IS NOT NULL AND (created_at AT TIME ZONE 'Africa/Douala')::date=$1::date) AS published,
      (SELECT COUNT(*)::int FROM auto_prediction_reviews WHERE status='pending' AND id<>$2 AND (created_at AT TIME ZONE 'Africa/Douala')::date=$1::date) AS pending`, [today,id]);
    if (Number(usage.rows[0].published||0) + Number(usage.rows[0].pending||0) >= AUTO_DAILY_LIMIT) {
      await client.query('ROLLBACK');
      return res.status(429).json({error:`La limite de ${AUTO_DAILY_LIMIT} pronostics par jour est déjà atteinte.`});
    }
    const selectedMarket=(Array.isArray(v.markets)?v.markets:[]).find(m=>{
      const label=String(m.label||'').trim().toLocaleLowerCase('fr');
      return label && (prediction.toLocaleLowerCase('fr')===label || prediction.toLocaleLowerCase('fr').startsWith(label+' ') || label.startsWith(prediction.toLocaleLowerCase('fr')));
    });
    if(!selectedMarket || Number(selectedMarket.odds)<1.20){
      await client.query('ROLLBACK');
      return res.status(400).json({error:'Choisissez un marché proposé avec une cote vérifiée d’au moins 1,20.'});
    }
    const selectedConfidence=Number(selectedMarket.probability||v.confidence||0);
    await client.query(`INSERT INTO tickets(home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status,result_status,sport,source_fixture_id,confidence,markets)
      VALUES($1,$2,$3,$4,$5,$6,$7,FALSE,'published','pending',$8,$9,$10,$11::jsonb)
      ON CONFLICT (source_fixture_id) WHERE source_fixture_id IS NOT NULL DO NOTHING`,
      [v.home,v.away,v.league,v.kickoff,prediction,`${v.analysis} • Publication validée manuellement par l’administrateur.`,selectedConfidence>=70,v.sport,v.fixture_id,selectedConfidence,JSON.stringify(v.markets||[])]);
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


// Moteur distinct des Montantes VIP : sélection renforcée, une publication maximum par jour.
let montanteRunning = false;

// Collecte collective de calendrier pour la montante VIP. Les sources sont confrontées et dédupliquées.
async function getMontanteFixtures(day) {
  const providers = [['Consensus multi-sources', getCollectiveTodayFixtures]];

  console.info(`[Montante] Collecte des calendriers pour la date cible ${day} (Africa/Douala).`);
  const all = [];
  const seen = new Set();
  for (const [name, load] of providers) {
    try {
      const rows = await load();
      for (const row of (Array.isArray(rows) ? rows : [])) {
        const home = String(row.teams?.home?.name || '').trim();
        const away = String(row.teams?.away?.name || '').trim();
        const date = String(row.fixture?.date || '').slice(0, 16);
        const key = `${normalizeOddsText(home)}|${normalizeOddsText(away)}|${date}`;
        if (!home || !away || !row.fixture?.date || seen.has(key)) continue;
        seen.add(key);
        all.push({ ...row, source: row.source || name });
      }
      console.info(`[Montante] ${name}: ${Array.isArray(rows) ? rows.length : 0} rencontre(s).`);
    } catch (error) {
      console.warn(`[Montante] Source calendrier ${name} indisponible:`, error.message);
    }
  }
  return all;
}

async function reviewStandardPredictionCandidatesWithGemini(candidates) {
  if (!process.env.GEMINI_API_KEY) throw new Error('Publication suspendue : GEMINI_API_KEY est absente, contrôle IA obligatoire.');
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const dossier = candidates.map(c => ({
    fixture_id: String(c.fixtureId), match: `${c.item.teams.home.name} — ${c.item.teams.away.name}`,
    league: c.item.league?.name || 'Football', kickoff: c.item.fixture.date,
    selection: c.best.label, market: c.best.market, probability_percent: c.best.probability,
    decimal_odds: c.best.odds, bookmaker_probability_percent: c.best.oddsProbability,
    edge_points: c.best.edge, expected_value: c.best.expectedValue,
    bookmaker: c.best.bookmaker || null, analysis: String(c.analysis || '').slice(0,1800)
  }));
  const raw = await generateGemini([{ role:'user', parts:[{ text:
    `Tu es l'auditeur qualité et risque de DICTATEUR PRONOS. Examine chaque pronostic calculé par le moteur statistique. Vérifie la cohérence entre match, marché, sélection, statistiques décrites et chiffres fournis. Tu ne dois JAMAIS recalculer, inventer ou modifier les probabilités, cotes, équipes ou statistiques. Tu ne dois pas proposer un autre pari. Rejette seulement les dossiers manifestement incohérents, contradictoires ou insuffisamment documentés. Pour chaque identifiant, donne exactement une décision. Réponds uniquement en JSON strict : {"rejected":[{"fixture_id":"identifiant exact","reason":"motif bref"}],"approved_fixture_ids":["identifiant exact"]}. Chaque identifiant reçu doit apparaître dans une seule des deux listes. Aucun identifiant supplémentaire. Si aucun problème manifeste, approuve le candidat.
DOSSIERS : ${JSON.stringify(dossier)}` }] }], { responseMimeType:'application/json', maxOutputTokens:1400 }, 40000);
  const cleaned = String(raw).replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'').trim();
  let parsed;
  try { parsed = JSON.parse(cleaned); } catch { throw new Error('Contrôle Gemini des pronostics impossible : réponse JSON invalide. Aucun pronostic ne sera publié.'); }
  if (!parsed || !Array.isArray(parsed.rejected) || !Array.isArray(parsed.approved_fixture_ids)) throw new Error('Contrôle Gemini incomplet : format invalide. Aucun pronostic ne sera publié.');
  const validIds = new Set(candidates.map(c=>String(c.fixtureId)));
  const rejected = new Map();
  for (const item of parsed.rejected) {
    const id = String(item?.fixture_id ?? '');
    if (!validIds.has(id) || rejected.has(id)) throw new Error('Contrôle Gemini invalide : identifiant rejeté inconnu ou dupliqué. Aucun pronostic ne sera publié.');
    rejected.set(id,String(item.reason || 'Risque ou incohérence signalé par Gemini').slice(0,240));
  }
  const approved = new Set();
  for (const value of parsed.approved_fixture_ids) {
    const id=String(value);
    if (!validIds.has(id) || approved.has(id) || rejected.has(id)) throw new Error('Contrôle Gemini invalide : identifiant approuvé inconnu ou dupliqué. Aucun pronostic ne sera publié.');
    approved.add(id);
  }
  for (const id of validIds) if (!approved.has(id) && !rejected.has(id)) throw new Error('Contrôle Gemini incomplet : tous les pronostics doivent être évalués. Aucun pronostic ne sera publié.');
  return [...rejected].map(([fixture_id,reason])=>({fixture_id,reason}));
}

async function reviewMontanteCandidatesWithGemini(candidates) {
  if (!process.env.GEMINI_API_KEY) throw new Error('Montante suspendue : GEMINI_API_KEY est absente, contrôle IA impossible.');
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const dossier = candidates.map(c => ({
    fixture_id: c.fixture_id, match: `${c.home} — ${c.away}`, league: c.league,
    kickoff: c.kickoff, market: c.market.market, selection: c.market.label,
    probability_percent: c.market.probability, decimal_odds: c.market.odds,
    edge_points: c.market.edge, expected_value: c.market.expectedValue,
    odds_source: c.market.oddsSource || c.market.bookmaker || null,
    statistics_source: c.statisticsSource || null,
    data_quality: c.dataQuality || null
  }));
  const raw = await generateGemini([{
    role: 'user',
    parts: [{ text: `Tu es un auditeur de risque football. Contrôle les candidats calculés par un moteur statistique indépendant. Tu ne dois JAMAIS recalculer, inventer ou modifier les probabilités, cotes ou statistiques. Rejette uniquement un candidat présentant une incohérence manifeste, des données insuffisantes/contradictoires, un marché mal associé au match, ou un risque évident. Ne rejette pas simplement parce que le pari est incertain. Réponds uniquement en JSON strict sous la forme {"rejected":[{"fixture_id":"...","reason":"..."}],"approved_fixture_ids":["..."]}. Les identifiants doivent être repris exactement. Si aucun problème manifeste, rejected doit être [].
CANDIDATS : ${JSON.stringify(dossier)}` }]
  }], { maxOutputTokens: 700 }, 35000);
  const cleaned = String(raw).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed;
  try { parsed = JSON.parse(cleaned); } catch { throw new Error('Contrôle IA de la montante impossible : réponse Gemini non conforme au JSON attendu.'); }
  if (!parsed || !Array.isArray(parsed.rejected) || !Array.isArray(parsed.approved_fixture_ids)) {
    throw new Error('Contrôle IA de la montante impossible : format de réponse invalide.');
  }
  const validIds = new Set(candidates.map(c => String(c.fixture_id)));
  const rejectedIds = new Set();
  for (const item of parsed.rejected) {
    const id = String(item?.fixture_id ?? '');
    if (!validIds.has(id) || rejectedIds.has(id)) throw new Error('Contrôle IA invalide : identifiant rejeté inconnu ou dupliqué. Aucun pari ne sera publié.');
    rejectedIds.add(id);
  }
  const approvedIds = new Set();
  for (const value of parsed.approved_fixture_ids) {
    const id = String(value);
    if (!validIds.has(id) || approvedIds.has(id) || rejectedIds.has(id)) throw new Error('Contrôle IA invalide : identifiant approuvé inconnu, dupliqué ou déjà rejeté. Aucun pari ne sera publié.');
    approvedIds.add(id);
  }
  for (const id of validIds) {
    if (!rejectedIds.has(id) && !approvedIds.has(id)) throw new Error('Contrôle IA incomplet : un ou plusieurs candidats n’ont pas été évalués. Aucun pari ne sera publié.');
  }
  return [...rejectedIds].map(id => {
    const item = parsed.rejected.find(x => String(x.fixture_id) === id);
    return { fixture_id: id, reason: String(item?.reason || 'Risque signalé par le contrôle IA').slice(0, 240) };
  });
}

async function getMontanteAutomationState() {
  const r = await pool.query(`SELECT *, (enabled AND ends_at > NOW()) AS active FROM montante_automation WHERE id=1`);
  return r.rows[0];
}
async function runAutomaticMontanteEngine() {
  if (montanteRunning) return { skipped:true, reason:'Analyse montante déjà en cours' };
  if (!process.env.GEMINI_API_KEY) return { skipped:true, reason:'GEMINI_API_KEY manquante : contrôle IA obligatoire avant publication VIP.' };
  montanteRunning = true;
  try {
    const state = await getMontanteAutomationState();
    if (!state || !state.enabled || !state.ends_at || new Date(state.ends_at).getTime() <= Date.now()) {
      await pool.query(`UPDATE montante_automation SET enabled=FALSE,last_message='Période terminée ou automatisation inactive',updated_at=NOW() WHERE id=1 AND enabled=TRUE AND ends_at<=NOW()`);
      return { skipped:true, reason:'Automatisation inactive ou expirée' };
    }
    const day = doualaDate();
    // Une montante est un ticket unique composé de plusieurs jambes. Le coup d'envoi
    // de la première sélection ne doit ni l'archiver ni autoriser un ticket de remplacement.
    const validPublished = await pool.query(`SELECT id,status FROM tickets WHERE is_montante=TRUE AND result_status='pending' ORDER BY created_at DESC LIMIT 1`);
    if (validPublished.rowCount) {
      console.info(`[Montante] Ticket #${validPublished.rows[0].id} toujours en attente : conservation du ticket complet, aucune nouvelle montante créée.`);
      return { skipped:true, reason:'Ticket Montante déjà publié et toujours en attente', ticketId:validPublished.rows[0].id };
    }
    const lockClient = await pool.connect();
    const lock = await lockClient.query(`SELECT pg_try_advisory_lock(58492024) AS locked`);
    if (!lock.rows[0].locked) { lockClient.release(); return { skipped:true, reason:'Verrou montante occupé' }; }
    try {
      // L'historique des exécutions ne constitue pas une preuve qu'un ticket
      // est encore visible. Seul le ticket actif vérifié plus haut bloque une
      // nouvelle génération ; un ancien run 'published' ne doit pas bloquer
      // après archivage du ticket ou une incohérence d'affichage.
      const previousRun = await pool.query(`SELECT run_date,outcome,ticket_id FROM montante_automation_runs WHERE run_date=$1::date ORDER BY created_at DESC LIMIT 1`,[day]);
      if (previousRun.rowCount) {
        const run = previousRun.rows[0];
        const linked = run.ticket_id ? await pool.query(`SELECT id,status,result_status,kickoff FROM tickets WHERE id=$1`,[run.ticket_id]) : {rows:[]};
        console.info(`[Montante][Diagnostic] Historique du jour : outcome=${run.outcome}, ticket_id=${run.ticket_id || 'aucun'}, ticket=${linked.rows[0] ? `${linked.rows[0].status}/${linked.rows[0].result_status} kickoff=${linked.rows[0].kickoff}` : 'introuvable'}. L'historique seul ne bloque pas la génération.`);
      }
      console.info(`[Montante] Début analyse • date cible Africa/Douala=${day} • plafond publication=1/jour.`);
      const fixtures = await getMontanteFixtures(day);
      console.info(`[Montante] Calendriers : ${Array.isArray(fixtures) ? fixtures.length : 0} rencontre(s) brutes reçues.`);
      const now = Date.now();
      const validStatuses = new Set(['FT','AET','PEN','CANC','PST','CST','ABD','AWD','WO','SUSP','INT']);
      const upcoming = (Array.isArray(fixtures)?fixtures:[]).filter(x => {
        const kickoff = x?.fixture?.date;
        const kickoffTime = new Date(kickoff).getTime();
        const kickoffDay = doualaDateFor(kickoff);
        const valid = !!x?.fixture?.id && !!x?.teams?.home?.name && !!x?.teams?.away?.name && Number.isFinite(kickoffTime) && kickoffDay === day && kickoffTime > now && !validStatuses.has(String(x.fixture.status?.short || '').toUpperCase());
        if (!valid && kickoff) console.info(`[Montante] Rencontre écartée (date/état invalide) : ${x.teams?.home?.name || '?'} — ${x.teams?.away?.name || '?'} • coup d'envoi=${kickoff} • date Douala=${kickoffDay || 'invalide'} • cible=${day} • statut=${x.fixture?.status?.short || 'inconnu'}`);
        return valid;
      }).sort((a,b)=>new Date(a.fixture.date)-new Date(b.fixture.date)).slice(0,20);
      console.info(`[Montante] Après filtre strict du jour ${day} : ${upcoming.length} rencontre(s) éligible(s).`);
      if (!upcoming.length) {
        const message = 'Match indisponible actuellement. Aucune rencontre fiable disponible pour la montante du jour.';
        await pool.query(`UPDATE montante_automation SET last_run_at=NOW(),last_message=$1,updated_at=NOW() WHERE id=1`, [message]);
        console.info(`[Montante] ${message}`);
        return {ok:true,published:0,unavailable:true,message,targetDate:day};
      }
      if (process.env.ODDFEEDS_KEY) {
        try { await preloadOddFeedsOddsForFixtures(upcoming); }
        catch (e) { console.warn('[OddFeeds] Préchargement des cotes de la montante impossible :',e.message); }
      }
      const candidates=[];
      for (const item of upcoming) {
        let homeForm, awayForm;
        try { [homeForm,awayForm]=await Promise.all([getRecentTeamForm(item.teams.home.id,item.teams.home.name,item._teamSourceIds?.home),getRecentTeamForm(item.teams.away.id,item.teams.away.name,item._teamSourceIds?.away)]); } catch(e) { continue; }
        if (!homeForm || !awayForm || Number(homeForm.played)<5 || Number(awayForm.played)<5) continue;
        let raw=buildMarketCandidates(homeForm,awayForm,item.teams.home.name,item.teams.away.name);
        if (!raw.length) continue;
        try { const lc=await getLearningContext(item.teams.home.name,item.teams.away.name,item.league?.name||'Football'); raw=applyLearningToMarkets(raw,lc); } catch(e) {}
        let odds=[];
        if (process.env.THE_ODDS_API_KEY) { try { odds=odds.concat(await getOddsApiRowsForFixture(item)); } catch(e) { console.warn('Cotes montante The Odds API:',e.message); } }
        if (process.env.FIVEDOLLAR_API_KEY) { try { odds=odds.concat(await getFiveDollarFootballRowsForFixture(item)); } catch(e) { console.warn('Cotes montante 5DollarFootballAPI:',e.message); } }
        if (process.env.ODDFEEDS_KEY) { try { odds=odds.concat(await getOddFeedsRowsForFixture(item)); } catch(e) { console.warn('Cotes montante OddFeeds:',e.message); } }
        const eligible=attachOddsAndFilterMarkets(raw,odds).filter(m=>Number(m.odds)>=1.20 && Number(m.probability)>=70 && Number(m.edge)>=2 && Number(m.expectedValue)>0);
        if (!eligible.length) continue;
        const best=eligible[0];
        candidates.push({fixture_id:String(item.fixture.id),home:item.teams.home.name,away:item.teams.away.name,league:item.league?.name||'Football',kickoff:item.fixture.date,market:best,statisticsSource:[homeForm.source,awayForm.source].filter(Boolean).join(' / '),dataQuality:homeForm.comparisonNote||awayForm.comparisonNote||null});
      }
      candidates.sort((a,b)=>b.market.probability-a.market.probability || b.market.edge-a.market.edge || b.market.expectedValue-a.market.expectedValue);
      console.info(`[Montante] ${candidates.length} candidat(s) après vérification statistique et des cotes.`);
      // Gemini intervient après le calcul statistique : il peut seulement écarter
      // un candidat incohérent, jamais créer une sélection ni modifier les chiffres.
      let aiRejected = [];
      if (candidates.length) {
        console.info(`[Montante] Contrôle Gemini lancé pour ${candidates.length} candidat(s).`);
        try { aiRejected = await reviewMontanteCandidatesWithGemini(candidates); }
        catch (aiError) { console.error(`[Montante][Sécurité] Contrôle Gemini indisponible ou invalide : aucune montante ne sera publiée. ${aiError.message}`); throw aiError; }
        console.info(`[Montante] Contrôle Gemini terminé : ${aiRejected.length} rejet(s).`);
        const rejectedIds = new Set(aiRejected.map(x => x.fixture_id));
        for (const rejected of aiRejected) console.warn(`[Montante] Candidat écarté par Gemini ${rejected.fixture_id}: ${rejected.reason}`);
      }
      const approvedCandidates = candidates.filter(c => !aiRejected.some(x => x.fixture_id === String(c.fixture_id)));
      let choice=null;
      // D'abord le simple, si sa cote atteint déjà 1,50.
      const singles=approvedCandidates.filter(c=>c.market.odds>=1.50);
      if (singles.length) choice={legs:[singles[0]],odds:singles[0].market.odds,probability:singles[0].market.probability};
      // Sinon, essayer des combinés de 2 ou 3 matchs distincts, sans sélection corrélée du même match.
      if (!choice) {
        const combinations=[];
        for (let i=0;i<approvedCandidates.length;i++) for (let j=i+1;j<approvedCandidates.length;j++) {
          combinations.push([approvedCandidates[i],approvedCandidates[j]]);
          for (let k=j+1;k<approvedCandidates.length;k++) combinations.push([approvedCandidates[i],approvedCandidates[j],approvedCandidates[k]]);
        }
        const eligibleCombos=combinations.map(legs=>({legs,odds:legs.reduce((v,x)=>v*Number(x.market.odds),1),probability:legs.reduce((v,x)=>v*(Number(x.market.probability)/100),1)*100}))
          .filter(c=>c.odds>=1.50 && c.probability>=25)
          .sort((a,b)=>b.probability-a.probability || b.odds-a.odds);
        if(eligibleCombos.length){const bestCombo=eligibleCombos[0];choice={legs:bestCombo.legs,odds:Number(bestCombo.odds.toFixed(2)),probability:Number(bestCombo.probability.toFixed(1))};}
      }
      if (!choice) {
        const message=`Aucune montante publiée : ${approvedCandidates.length} sélection(s) restantes après contrôle statistique et IA (${aiRejected.length} écartée(s)). Cotes et dossier insuffisants pour atteindre une cote totale ≥ 1,50.`;
        await pool.query(`UPDATE montante_automation SET last_run_at=NOW(),last_message=$1,updated_at=NOW() WHERE id=1`,[message]);
        return {ok:true,published:0,message};
      }
      console.info(`[Montante] Décision moteur : publication envisagée pour ${choice.legs.length} sélection(s), cote totale ${choice.odds.toFixed(2)}.`);
      const first=choice.legs[0];
      if (!choice.legs.every(x => isValidTodayFixture(x.kickoff))) {
        const message='Match indisponible actuellement. Aucune rencontre fiable disponible pour la montante du jour.';
        await pool.query(`UPDATE montante_automation SET last_run_at=NOW(),last_message=$1,updated_at=NOW() WHERE id=1`,[message]);
        return {ok:true,published:0,unavailable:true,message,targetDate:day};
      }
      const names=choice.legs.map(x=>`${x.home} — ${x.away}`).join(' + ');
      const picks=choice.legs.map(x=>({fixture_id:x.fixture_id,home:x.home,away:x.away,league:x.league,kickoff:x.kickoff,market:x.market.market,label:x.market.label,odds:x.market.odds,probability:x.market.probability,edge:x.market.edge,bookmaker:x.market.bookmaker,oddsSource:x.market.oddsSource}));
      const prediction=choice.legs.length===1?`${first.market.label} • cote ${choice.odds.toFixed(2)}`:`COMBINÉ ${choice.legs.length} SÉLECTIONS • cote totale ${choice.odds.toFixed(2)}`;
      const analysis=`MONTANTE VIP AUTOMATIQUE — Analyse renforcée. ${choice.legs.map((x,i)=>`${i+1}. ${x.home} — ${x.away} : ${x.market.label}, cote ${x.market.odds.toFixed(2)}, probabilité estimée ${x.market.probability.toFixed(1)}%, avantage estimé ${x.market.edge.toFixed(1)} points (${x.market.bookmaker||'source bookmaker non précisée'}).`).join(' ')} Cote totale : ${choice.odds.toFixed(2)}. Probabilité combinée indicative : ${choice.probability.toFixed(1)}%, calculée par multiplication des probabilités estimées sous hypothèse d’indépendance ; cette hypothèse peut être imparfaite. Les probabilités sont des estimations et ne garantissent aucun gain. Les résultats des combinés doivent être contrôlés jambe par jambe avant règlement.`;
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        const locked=await client.query(`SELECT * FROM montante_automation WHERE id=1 FOR UPDATE`);
        const fresh=locked.rows[0];
        if (!fresh.enabled || !fresh.ends_at || new Date(fresh.ends_at).getTime()<=Date.now()) { await client.query('ROLLBACK'); return {skipped:true,reason:'Période arrêtée ou expirée'}; }
        const alreadyPublished = await client.query(`
          SELECT r.ticket_id AS id, t.status, t.result_status
          FROM montante_automation_runs r
          LEFT JOIN tickets t ON t.id=r.ticket_id
          WHERE r.run_date=$1::date AND r.outcome='published'
          ORDER BY r.created_at DESC LIMIT 1
        `,[day]);
        if (alreadyPublished.rowCount) {
          await client.query('ROLLBACK');
          return {skipped:true,reason:'Coupon Montante déjà publié aujourd’hui : il reste figé jusqu’au lendemain, quel que soit son résultat.',ticketId:alreadyPublished.rows[0].id};
        }
        const existingDailyTicket = await client.query(`
          SELECT id,status,result_status FROM tickets
          WHERE is_montante=TRUE AND (created_at AT TIME ZONE 'Africa/Douala')::date=$1::date
          ORDER BY id DESC LIMIT 1
        `,[day]);
        if (existingDailyTicket.rowCount) {
          await client.query('ROLLBACK');
          return {skipped:true,reason:'Un coupon Montante existe déjà pour aujourd’hui ; aucun remplacement avant demain.',ticketId:existingDailyTicket.rows[0].id};
        }
        const inserted=await client.query(`INSERT INTO tickets(home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status,result_status,sport,source_fixture_id,confidence,markets)
          VALUES($1,$2,$3,$4,$5,$6,TRUE,TRUE,'published','pending','football',NULL,$7,$8::jsonb) RETURNING id`,[choice.legs.map(x=>x.home).join(' + '),choice.legs.map(x=>x.away).join(' + '),choice.legs.map(x=>x.league).join(' / '),choice.legs.reduce((v,x)=>new Date(x.kickoff)<new Date(v)?x.kickoff:v,first.kickoff),prediction,analysis,choice.probability,JSON.stringify(picks)]);
        await client.query(`INSERT INTO montante_automation_runs(run_date,outcome,ticket_id,total_odds,combined_probability,details,message) VALUES($1::date,'published',$2,$3,$4,$5::jsonb,$6) ON CONFLICT(run_date) DO UPDATE SET outcome='published',ticket_id=EXCLUDED.ticket_id,total_odds=EXCLUDED.total_odds,combined_probability=EXCLUDED.combined_probability,details=EXCLUDED.details,message=EXCLUDED.message,created_at=NOW()`,[day,inserted.rows[0].id,choice.odds,choice.probability,JSON.stringify(picks),`Montante VIP publiée : ${prediction}`]);
        await client.query(`UPDATE montante_automation SET last_publish_date=$1::date,last_run_at=NOW(),last_message=$2,updated_at=NOW() WHERE id=1`,[day,`Montante VIP publiée • cote ${choice.odds.toFixed(2)}`]);
        await client.query('COMMIT');
        console.info(`[Montante][Diagnostic] Ticket réellement enregistré : id=${inserted.rows[0].id}, kickoff=${choice.legs.reduce((v,x)=>new Date(x.kickoff)<new Date(v)?x.kickoff:v,first.kickoff)}, cote=${choice.odds.toFixed(2)}, jambes=${choice.legs.length}.`);
        const verify = await pool.query(`SELECT id,status,result_status,is_montante,is_premium,kickoff FROM tickets WHERE id=$1`,[inserted.rows[0].id]);
        console.info(`[Montante][Diagnostic] Vérification PostgreSQL après COMMIT : ${verify.rowCount ? JSON.stringify(verify.rows[0]) : 'ticket introuvable après insertion'}.`);
        return {ok:true,published:1,ticketId:inserted.rows[0].id,odds:choice.odds,probability:choice.probability};
      } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); }
    } finally { await lockClient.query('SELECT pg_advisory_unlock(58492024)').catch(()=>{}); lockClient.release(); }
  } catch(error) {
    console.error('Moteur Montantes VIP:',error.message);
    await pool.query(`UPDATE montante_automation SET last_run_at=NOW(),last_message=$1,updated_at=NOW() WHERE id=1`,[`Erreur moteur : ${String(error.message).slice(0,350)}`]).catch(()=>{});
    return {ok:false,error:error.message};
  } finally { montanteRunning=false; }
}
app.get('/api/admin/montante-automation',admin,async(req,res)=>{
  try { const [state,history]=await Promise.all([getMontanteAutomationState(),pool.query(`SELECT * FROM montante_automation_runs ORDER BY run_date DESC LIMIT 20`)]); res.json({state,history:history.rows,running:montanteRunning,configured:!!(process.env.SPORTMONKS_API_TOKEN||process.env.FOOTBALL_DATA_API_KEY||process.env.THE_ODDS_API_KEY||(process.env.FIVEDOLLAR_API_KEY&&process.env.FIVEDOLLAR_ATTRIBUTION_CONFIRMED==='true')||process.env.ODDFEEDS_KEY),oddsConfigured:!!(process.env.THE_ODDS_API_KEY||(process.env.FIVEDOLLAR_API_KEY&&process.env.FIVEDOLLAR_ATTRIBUTION_CONFIRMED==='true')||process.env.ODDFEEDS_KEY),aiConfigured:!!process.env.GEMINI_API_KEY}); }
  catch(e){res.status(500).json({error:'Impossible de charger l’automatisation des montantes.'});}
});
app.post('/api/admin/montante-automation/start',admin,async(req,res)=>{
  try { const rawDays=Number(req.body.days); if(!Number.isInteger(rawDays)||rawDays<1||rawDays>90)return res.status(400).json({error:'La durée doit être comprise entre 1 et 90 jours.'}); const days=rawDays; if(!process.env.GEMINI_API_KEY)return res.status(400).json({error:'GEMINI_API_KEY est nécessaire pour le contrôle IA des montantes VIP.'}); if(!process.env.THE_ODDS_API_KEY&&!(process.env.FIVEDOLLAR_API_KEY&&process.env.FIVEDOLLAR_ATTRIBUTION_CONFIRMED==='true')&&!process.env.ODDFEEDS_KEY)return res.status(400).json({error:'Configurez une source de cotes vérifiable : The Odds API, 5DollarFootballAPI avec son attribution publique, ou OddFeeds.'});
    const r=await pool.query(`UPDATE montante_automation SET enabled=TRUE,starts_at=NOW(),ends_at=NOW()+($1::int * INTERVAL '1 day'),last_publish_date=NULL,last_message=$2,updated_at=NOW() WHERE id=1 RETURNING *`,[days,`Automatisation activée pour ${days} jour(s).`]); res.json({ok:true,state:r.rows[0],message:`Automatisation activée pour ${days} jour(s).`}); setImmediate(()=>runAutomaticMontanteEngine());
  }catch(e){res.status(500).json({error:'Impossible de démarrer l’automatisation.'});}
});
app.post('/api/admin/montante-automation/stop',admin,async(req,res)=>{
  try { const r=await pool.query(`UPDATE montante_automation SET enabled=FALSE,last_message='Arrêt manuel par l’administrateur',updated_at=NOW() WHERE id=1 RETURNING *`); res.json({ok:true,state:r.rows[0],message:'Automatisation arrêtée. Les tickets déjà publiés sont conservés.'}); }
  catch(e){res.status(500).json({error:'Impossible d’arrêter l’automatisation.'});}
});
app.post('/api/admin/montante-automation/run',admin,async(req,res)=>{ if(montanteRunning)return res.status(409).json({error:'Une analyse des montantes est déjà en cours.'}); console.info(`[Montante] Demande manuelle reçue par l’administrateur • date cible=${doualaDate()} (Africa/Douala).`); res.json({ok:true,started:true,message:'Analyse lancée. Vérification des rencontres du jour en cours.'}); setImmediate(()=>runAutomaticMontanteEngine().then(result=>console.info('[Montante] Résultat final analyse manuelle :',JSON.stringify(result))).catch(err=>console.error('[Montante] Échec analyse manuelle :',err.message))); });

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function requestGeminiModel(model, contents, generationConfig, timeoutMs) {
  let response;
  try {
    response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      // Gemini 3.8 Flash n'accepte plus le paramètre temperature.
      body: JSON.stringify({ contents, generationConfig }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError';
    throw Object.assign(new Error(timedOut ? `Gemini (${model}) n’a pas répondu dans le délai autorisé.` : `Connexion à Gemini impossible : ${String(error.message || error).slice(0,160)}`), { status: 504, provider: true, transient: true });
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload.error?.message || `Service IA HTTP ${response.status}`;
    throw Object.assign(new Error(message.slice(0,240)), { status: response.status, provider: true, transient: GEMINI_TRANSIENT_STATUSES.has(response.status) });
  }
  const raw = payload.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('').trim();
  if (!raw) throw Object.assign(new Error('Le service IA n’a pas retourné de réponse exploitable.'), { status: 502, provider: true, transient: true });
  return raw;
}
async function generateGemini(contents, generationConfig = {}, timeoutMs = 45000) {
  if (!process.env.GEMINI_API_KEY) throw Object.assign(new Error('GEMINI_API_KEY n’est pas configurée.'), { status: 503, provider: true });
  const config = { maxOutputTokens: 2200, ...generationConfig };
  const models = [GEMINI_MODEL, GEMINI_FALLBACK_MODEL].filter((model, index, list) => model && list.indexOf(model) === index);
  const started = Date.now();
  const perAttemptTimeout = Math.max(8000, Math.floor((timeoutMs - 700) / 3));
  let lastError;
  for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
    // Deux essais sur le modèle principal, puis un essai sur le modèle de secours.
    const attempts = modelIndex === 0 ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining < 3000) break;
      try {
        return await requestGeminiModel(models[modelIndex], contents, config, Math.min(perAttemptTimeout, remaining - 500));
      } catch (error) {
        lastError = error;
        if (!error.transient) throw Object.assign(error, { status: error.status === 401 || error.status === 403 || error.status === 400 ? 502 : error.status });
        console.warn(`Gemini indisponible (${models[modelIndex]}, essai ${attempt + 1}) : ${String(error.message || error).slice(0,180)}`);
        if (attempt < attempts - 1 || modelIndex < models.length - 1) await sleep(500);
      }
    }
  }
  if (Date.now() - started >= timeoutMs - 1000) throw Object.assign(new Error('Gemini n’a pas répondu après les tentatives automatiques. Votre quota a été restitué ; réessayez dans quelques instants.'), { status: 504, provider: true });
  throw Object.assign(new Error(`Gemini est temporairement indisponible après plusieurs tentatives. ${String(lastError?.message || 'Réessayez plus tard.').slice(0,180)}`), { status: lastError?.status === 429 ? 429 : 503, provider: true });
}
function normalizeTeamName(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\b(fc|cf|sc|ac|as|afc|club|football|de|the)\b/g, ' ').replace(/[^a-z0-9]/g, '');
}
async function enrichCouponFootballSelections(selections) {
  const football = (selections || []).filter(s => String(s.sport || '').toLowerCase().includes('foot') || String(s.match || '').includes('—') || String(s.match || '').includes(' vs ')).slice(0, 2);
  if (!football.length) return { note: 'Aucune sélection de football clairement identifiable. Les données sportives en direct ne sont pas disponibles pour les autres sports dans cette version.', matches: [] };
  try {
    const upcoming = await getCollectiveTodayFixtures();
    const enriched = [];
    for (const selection of football) {
      const title = normalizeTeamName(selection.match);
      const found = upcoming.find(f => {
        const home = normalizeTeamName(f.teams?.home?.name), away = normalizeTeamName(f.teams?.away?.name);
        return home && away && title.includes(home) && title.includes(away);
      });
      if (!found) { enriched.push({ match: selection.match, status: 'non_identifié', detail: 'Match non retrouvé dans les calendriers sportifs collectifs ; aucune statistique actuelle ne peut être confirmée.' }); continue; }
      try {
        const [homeForm, awayForm] = await Promise.all([
          getRecentTeamForm(found.teams.home.id, found.teams.home.name, found._teamSourceIds?.home),
          getRecentTeamForm(found.teams.away.id, found.teams.away.name, found._teamSourceIds?.away)
        ]);
        enriched.push({ match: `${found.teams.home.name} — ${found.teams.away.name}`, league: found.league?.name, kickoff: found.fixture?.date, home: formText(homeForm), away: formText(awayForm), status: homeForm && awayForm ? 'statistiques_vérifiées' : 'statistiques_insuffisantes', sources: found._sources || [] });
      } catch (e) { enriched.push({ match: selection.match, status: 'statistiques_indisponibles', detail: e.message }); }
    }
    return { note: 'Vérification par les calendriers et historiques collectifs disponibles. Une statistique est déclarée vérifiée uniquement si les sources fournissent au moins cinq matchs terminés.', matches: enriched };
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
    const raw = await generateGemini(contents, { maxOutputTokens: 700 }, 40000);
    res.json({ ok: true, answer: raw, remaining: Math.max(0, 20 - Number(reserved.rows[0].messages)) });
  } catch (error) {
    if (chatReserved && chatUsageDay) await pool.query('UPDATE ai_chat_daily_usage SET messages=GREATEST(0,messages-1) WHERE user_id=$1 AND usage_day=$2', [req.session.user.id, chatUsageDay]).catch(e => console.error('Assistant quota rollback:', e));
    console.error('Assistant utilisateur:', error.message);
    res.status(error.status || 502).json({ error: error.status === 429 ? 'Gemini est temporairement saturé (limite de requêtes). Réessayez dans une minute.' : error.status === 504 ? 'Le délai de réponse de Gemini est dépassé. Votre quota a été restitué ; réessayez.' : `Erreur IA : ${String(error.message || 'service indisponible').slice(0,220)}. Votre quota a été restitué.` });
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
    const extractionRaw = await generateGemini([{ role: 'user', parts: [{ text: extractionPrompt }, { inline_data: { mime_type: mime, data: req.file.buffer.toString('base64') } }] }], { responseMimeType: 'application/json', maxOutputTokens: 1200 }, 55000);
    let extracted;
    try { extracted = JSON.parse(extractionRaw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
    catch { throw Object.assign(new Error('La capture n’a pas pu être lue correctement. Essayez une image plus nette.'), { status: 502, provider: true }); }
    const sportsContext = await enrichCouponFootballSelections(extracted.selections || []);
    const analysisPrompt = `Tu es un analyste sportif prudent. Analyse ce coupon en profondeur, mais ne fabrique aucune donnée. Données extraites de la capture : ${JSON.stringify(extracted)}. Données statistiques vérifiées : ${JSON.stringify(sportsContext)}.\nPour chaque sélection, évalue le marché réel, la cohérence du choix, les risques liés au type de pari, la cote et sa probabilité implicite (1/cote si cote numérique), puis compare uniquement aux statistiques réellement fournies. Les statistiques de forme portent sur les 5 derniers matchs; elles ne prouvent pas le résultat futur. Pour basketball/tennis, marchés corners/cartons, blessures, confrontations directes ou classement non documentés, indique explicitement "données non vérifiées". Si le match n'a pas été identifié, ne donne aucune statistique spécifique. Ne prétends jamais avoir consulté des données absentes. Évalue les sélections indépendamment puis le risque global du combiné, l'effet du nombre de sélections et les éventuelles corrélations évidentes. N'affirme pas qu'une sélection est sûre.\nRéponds en JSON strict avec clés: titre (string), selections (array d'objets {sport,match,marche,choix,cote,risque,justification,statistiques,probabilite_implicite}), cote_totale (string), niveau_global (faible|modere|eleve|indetermine), points_faibles (array), analyse (string), alternative_prudente (string), limites (string), sources (array de strings). Risque: faible|moyen|élevé|indéterminé. L'alternative doit être une piste hypothétique, jamais une garantie. Sources doivent mentionner uniquement les données effectivement utilisées. Réponds en français.`;
    const finalRaw = await generateGemini([{ role: 'user', parts: [{ text: analysisPrompt }] }], { responseMimeType: 'application/json', maxOutputTokens: 1800 }, 55000);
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
    res.status(error.status || 502).json({ error: error.status === 429 ? 'Gemini est temporairement saturé. Réessayez plus tard ; votre quota a été restitué.' : error.status === 504 ? 'L’analyse IA a dépassé le délai autorisé. Votre quota a été restitué ; réessayez.' : `Analyse IA impossible : ${String(error.message || 'erreur inconnue').slice(0,200)}. Votre quota a été restitué.` });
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

app.get('/api/history', user, async (req, res) => {
  try {
    // L'administrateur consulte l'historique global ; chaque membre ne voit que ses tickets débloqués.
    const r = req.session.user.is_admin
      ? await pool.query("SELECT id,home,away,league,kickoff,is_premium,is_montante,result_status,status FROM tickets ORDER BY id DESC LIMIT 500")
      : await pool.query("SELECT t.id,t.home,t.away,t.league,t.kickoff,t.is_premium,t.is_montante,t.result_status,t.status,x.created_at AS unlocked_at FROM unlocks x JOIN tickets t ON t.id=x.ticket_id WHERE x.user_id=$1 ORDER BY x.created_at DESC LIMIT 300", [req.session.user.id]);
    res.json({ tickets: r.rows });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger l’historique.' }); }
});

app.get('/api/public/stats', async (req, res) => {
  try {
    const r = await pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE result_status='won')::int AS won, COUNT(*) FILTER (WHERE result_status='lost')::int AS lost, COUNT(*) FILTER (WHERE result_status='pending' AND status='published')::int AS pending FROM tickets WHERE status IN ('published','archived')");
    const s = r.rows[0];
    const settled = s.won + s.lost;
    res.json({ total: s.total, won: s.won, lost: s.lost, pending: s.pending, hitRate: settled ? Math.round(s.won / settled * 100) : 0 });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de charger les statistiques publiques.' }); }
});

app.get('/api/admin/diagnostics/publications', admin, async (req,res) => {
  try {
    const today = doualaDate();
    const [byType, recent, montanteRuns] = await Promise.all([
      pool.query(`SELECT
        CASE WHEN is_montante THEN 'montante' WHEN is_premium THEN 'vip' ELSE 'gratuit' END AS category,
        status,result_status,COUNT(*)::int AS count,
        COUNT(*) FILTER (WHERE kickoff IS NOT NULL AND (kickoff AT TIME ZONE 'Africa/Douala')::date=$1::date AND kickoff>NOW())::int AS visible_today
        FROM tickets GROUP BY 1,2,3 ORDER BY 1,2,3`,[today]),
      pool.query(`SELECT id,home,away,is_premium,is_montante,status,result_status,kickoff,source_fixture_id,created_at
        FROM tickets ORDER BY id DESC LIMIT 20`),
      pool.query(`SELECT run_date,outcome,ticket_id,total_odds,message,created_at FROM montante_automation_runs ORDER BY created_at DESC LIMIT 5`)
    ]);
    res.json({todayDouala:today,byType:byType.rows,recentTickets:recent.rows,montanteRuns:montanteRuns.rows});
  } catch(error) {
    console.error('[Diagnostic publications] ',error);
    res.status(500).json({error:'Impossible de vérifier les publications.'});
  }
});

// Scores football du jour (heure de Douala), actualisés indépendamment du règlement.
// Les scores en cours sont informatifs : seul un score final vérifié peut régler un coupon.
let liveFootballScoresCache = { expires: 0, date: '', matches: [] };
async function getLiveFootballScoresToday() {
  const today = doualaDate();
  if (liveFootballScoresCache.date === today && liveFootballScoresCache.expires > Date.now()) return liveFootballScoresCache.matches;
  const compactDate = today.replace(/-/g, '');
  const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${compactDate}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'DICTATEUR-PRONOS/1.2' },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`ESPN live football HTTP ${response.status}`);
  const payload = await response.json();
  const matches = (payload.events || []).map(event => {
    const comp = event.competitions?.[0];
    const teams = comp?.competitors || [];
    const home = teams.find(x => x.homeAway === 'home') || teams[0];
    const away = teams.find(x => x.homeAway === 'away') || teams[1];
    if (!home?.team || !away?.team || !event.date) return null;
    const localDate = settlementLocalDate(event.date);
    if (localDate !== today) return null;
    const statusType = comp?.status?.type || event.status?.type || {};
    const state = String(statusType.state || '').toLowerCase();
    const completed = !!statusType.completed || state === 'post';
    const live = state === 'in' || state === 'live' || state === 'halftime';
    const postponed = state === 'postponed' || String(statusType.name || '').toLowerCase() === 'postponed';
    return {
      id: String(event.id || ''), home: home.team.displayName || home.team.name,
      away: away.team.displayName || away.team.name,
      kickoff: event.date, league: event.league?.name || payload.leagues?.[0]?.name || 'Football',
      homeScore: home.score == null || home.score === '' ? null : Number(home.score),
      awayScore: away.score == null || away.score === '' ? null : Number(away.score),
      state: completed ? 'finished' : live ? 'live' : postponed ? 'postponed' : 'scheduled',
      status: statusType.shortDetail || statusType.detail || statusType.name || 'À venir',
      clock: comp?.status?.displayClock || null,
      period: comp?.status?.period || null
    };
  }).filter(Boolean);
  liveFootballScoresCache = { date: today, expires: Date.now() + 60 * 1000, matches };
  return matches;
}
function findLiveScoreForTicket(ticket, matches) {
  if (!ticket?.home || !ticket?.away || !ticket?.kickoff) return null;
  const date = settlementLocalDate(ticket.kickoff);
  const candidates = matches.filter(m => settlementLocalDate(m.kickoff) === date &&
    settlementNameScore(ticket.home, m.home) >= 0.8 && settlementNameScore(ticket.away, m.away) >= 0.8);
  if (candidates.length !== 1) return null;
  const m = candidates[0];
  return { homeScore:m.homeScore, awayScore:m.awayScore, state:m.state, status:m.status, clock:m.clock, period:m.period, updatedAt:new Date().toISOString() };
}
app.get('/api/live-football-scores', async (req, res) => {
  try {
    const matches = await getLiveFootballScoresToday();
    res.json({ date:doualaDate(), matches, updatedAt:new Date().toISOString(), refreshAfterSeconds:60, source:'ESPN' });
  } catch (error) {
    console.error('[Scores football live]', error.message);
    res.status(502).json({ error:'Scores en direct momentanément indisponibles.', matches:[], source:'ESPN' });
  }
});

app.get('/api/tickets', async (req, res) => {
  try {
    const u = req.session.user;
    const isAdmin = !!u?.is_admin;
    const uid = u?.id || 0;
    const today = doualaDate();
    // Aucun ticket publié n'est archivé automatiquement au coup d'envoi.
    // Les pronostics restent visibles pendant le match et jusqu'à la confirmation du résultat.
    // Un abonnement actif constitue un accès acheté : on mémorise les tickets Premium/Montantes effectivement proposés au membre.
    if (u && !isAdmin) {
      const active = await pool.query('SELECT 1 FROM users WHERE id=$1 AND premium_until>NOW()', [uid]);
      if (active.rowCount) {
        await pool.query("INSERT INTO unlocks(user_id,ticket_id,access_type,credits_spent) SELECT $1,id,'subscription',0 FROM tickets WHERE status='published' AND result_status='pending' AND (is_premium=TRUE OR is_montante=TRUE) ON CONFLICT DO NOTHING", [uid]);
      }
    }
    const result = await pool.query(`
      SELECT t.*,
        CASE WHEN t.is_montante THEN ($1::boolean OR EXISTS(SELECT 1 FROM users pu WHERE pu.id=$2 AND pu.premium_until>NOW()))
             WHEN NOT t.is_premium OR $1::boolean OR EXISTS(SELECT 1 FROM unlocks x WHERE x.user_id=$2 AND x.ticket_id=t.id)
                  OR EXISTS(SELECT 1 FROM users pu WHERE pu.id=$2 AND pu.premium_until>NOW()) THEN TRUE ELSE FALSE END AS unlocked
      FROM tickets t
      WHERE t.status='published'
        AND (
          (t.is_montante=TRUE AND (t.created_at AT TIME ZONE 'Africa/Douala')::date=$3::date)
          OR
          (t.is_montante=FALSE AND t.kickoff IS NOT NULL
            AND (t.kickoff AT TIME ZONE 'Africa/Douala')::date=$3::date
            AND t.result_status='pending')
        )
        AND (NOT t.is_montante OR $1::boolean OR EXISTS(SELECT 1 FROM users mu WHERE mu.id=$2 AND mu.premium_until>NOW()))
      ORDER BY t.id DESC`, [isAdmin, uid, today]);
    let liveScores = [];
    try { liveScores = await getLiveFootballScoresToday(); } catch (scoreError) { console.warn('[Scores coupons] Source live indisponible :', scoreError.message); }
    res.json({ tickets: result.rows.map(t => ({ ...t, id: Number(t.id), prediction: t.unlocked ? t.prediction : null, analysis: t.unlocked ? t.analysis : null, liveScore: findLiveScoreForTicket(t, liveScores) })) });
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
    let accessType = 'subscription';
    let creditsSpent = 0;
    if (!premium.rowCount) {
      const debit = await client.query('UPDATE users SET credits=credits-1 WHERE id=$1 AND credits>=1', [req.session.user.id]);
      if (debit.rowCount === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Crédit insuffisant.' }); }
      accessType = 'credits';
      creditsSpent = 1;
    }
    await client.query('INSERT INTO unlocks(user_id,ticket_id,access_type,credits_spent) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [req.session.user.id, id, accessType, creditsSpent]);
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
    const normalizedKickoff = normalizeKickoffDate(kickoff);
    if (!normalizedKickoff || !isValidTodayFixture(normalizedKickoff)) return res.status(400).json({ error: 'Publication refusée : le coup d’envoi doit être aujourd’hui (Africa/Douala) et le match doit être encore à venir.' });
    const montante = !!is_montante;
    const result = await pool.query(`INSERT INTO tickets(home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'published') RETURNING id`, [String(home).trim(), String(away).trim(), String(league).trim(), normalizedKickoff, String(prediction).trim(), analysis || '', montante ? true : !!is_premium, montante]);
    res.json({ ok: true, id: Number(result.rows[0].id) });
  } catch (error) { console.error(error); res.status(500).json({ error: 'Impossible de publier le pronostic.' }); }
});
app.get('/api/admin/tickets', admin, async (req, res) => {
  try { const r = await pool.query("SELECT id,home,away,league,kickoff,is_premium,is_montante,result_status,status,markets FROM tickets WHERE status='published' OR (is_montante=TRUE AND status='archived' AND result_status='pending') ORDER BY id DESC"); res.json({ tickets: r.rows }); }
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
    const r = await pool.query("UPDATE tickets SET result_status=$1 WHERE id=$2 AND (status='published' OR (is_montante=TRUE AND status='archived'))", [result, Number(req.params.id)]);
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

// Extraction automatique des sélections d'un coupon collé par l'administrateur.
// Gemini ne fournit que la structure ; le règlement exige ensuite un match et un score vérifiés.
async function extractManualCouponSelections(content) {
  if (!process.env.GEMINI_API_KEY) return [];
  const prompt = `Extrais toutes les sélections de ce coupon sportif. N'invente aucune information. Réponds uniquement en JSON strict sous la forme {"selections":[{"sport":"football","home":"équipe domicile","away":"équipe extérieur","date":"YYYY-MM-DD","market":"1|N|2|1X|X2|12|OVER_0_5|UNDER_0_5|OVER_1_5|UNDER_1_5|OVER_2_5|UNDER_2_5|OVER_3_5|UNDER_3_5|OVER_4_5|UNDER_4_5|BTTS_YES|BTTS_NO","choice":"libellé exact"}]}. Pour les marchés non pris en charge, une équipe manquante, une date absente ou illisible, laisse la valeur vide et ne devine pas. Convertis uniquement les libellés clairement équivalents vers les codes autorisés. Si aucun match identifiable, retourne selections vide. Coupon :\n${content}`;
  try {
    const raw = await generateGemini([{ role: 'user', parts: [{ text: prompt }] }], { responseMimeType: 'application/json', maxOutputTokens: 3000 }, 35000);
    const clean = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const parsed = JSON.parse(clean);
    if (!Array.isArray(parsed.selections)) return [];
    const allowed = new Set(['1','N','2','1X','X2','12','OVER_0_5','UNDER_0_5','OVER_1_5','UNDER_1_5','OVER_2_5','UNDER_2_5','OVER_3_5','UNDER_3_5','OVER_4_5','UNDER_4_5','BTTS_YES','BTTS_NO']);
    return parsed.selections.slice(0,30).map(x => ({
      sport: String(x.sport || 'football').slice(0,30),
      home: String(x.home || '').trim().slice(0,120),
      away: String(x.away || '').trim().slice(0,120),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(x.date || '')) ? String(x.date) : '',
      market: allowed.has(String(x.market || '').toUpperCase()) ? String(x.market).toUpperCase() : '',
      choice: String(x.choice || '').trim().slice(0,180)
    }));
  } catch (error) {
    console.warn('[Coupon manuel] Extraction IA indisponible :', error.message);
    return [];
  }
}
function normalizeCouponTeam(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\b(fc|cf|sc|ac|as|afc|club|football|the)\b/g, ' ').replace(/[^a-z0-9]/g, '');
}
let manualSettlementRunning = false;
async function settleManualCombinations() {
  if (manualSettlementRunning) return { checked:0, settled:0, skipped:true };
  manualSettlementRunning = true;
  try {
  const pending = await pool.query(`SELECT id,selections FROM manual_combinations WHERE result_status='pending' AND jsonb_typeof(selections)='array' AND jsonb_array_length(selections)>0 ORDER BY id ASC LIMIT 50`);
  let settled = 0;
  for (const combo of pending.rows) {
    const legs = Array.isArray(combo.selections) ? combo.selections : [];
    let allWon = true, anyLost = false, fullyResolved = legs.length > 0;
    for (const leg of legs) {
      if (!leg.home || !leg.away || !leg.date || !leg.market) { fullyResolved = false; break; }
      const candidates = await pool.query(`SELECT id,source_fixture_id,home,away,league,kickoff,prediction,markets FROM tickets WHERE kickoff IS NOT NULL AND (kickoff AT TIME ZONE 'Africa/Douala')::date=$1::date ORDER BY id DESC LIMIT 300`, [leg.date]);
      const homeKey = normalizeCouponTeam(leg.home), awayKey = normalizeCouponTeam(leg.away);
      const match = homeKey && awayKey ? candidates.rows.find(t => {
        const h = normalizeCouponTeam(t.home), a = normalizeCouponTeam(t.away);
        const homeMatch = h === homeKey || (h.length >= 5 && homeKey.length >= 5 && (h.includes(homeKey) || homeKey.includes(h)));
        const awayMatch = a === awayKey || (a.length >= 5 && awayKey.length >= 5 && (a.includes(awayKey) || awayKey.includes(a)));
        return !!h && !!a && homeMatch && awayMatch;
      }) : null;
      if (!match) {
        const direct = await getFixtureResultByMatchDetails({home:leg.home,away:leg.away,kickoff:`${leg.date}T12:00:00+01:00`});
        if (!direct) { fullyResolved = false; break; }
        const directWon = evaluateMarketResult(leg.market,direct.home,direct.away);
        if (directWon === null) { fullyResolved = false; break; }
        if (!directWon) { anyLost = true; allWon = false; break; }
        continue;
      }
      const score = await getFixtureResultFromSources(match);
      if (!score) { fullyResolved = false; break; }
      const won = evaluateMarketResult(leg.market, score.home, score.away);
      if (won === null) { fullyResolved = false; break; }
      if (!won) { anyLost = true; allWon = false; break; }
    }
    // Une sélection perdante suffit à faire perdre le combiné ; sinon toutes doivent être vérifiées.
    if (anyLost || (fullyResolved && allWon)) {
      const result = anyLost ? 'lost' : 'won';
      const updated = await pool.query(`UPDATE manual_combinations SET result_status=$1,updated_at=NOW() WHERE id=$2 AND result_status='pending'`, [result, combo.id]);
      if (updated.rowCount) settled++;
    }
  }
  if (settled) console.log(`[Règlement coupons manuels] ${settled} combiné(s) réglé(s).`);
  return { checked: pending.rowCount, settled };
  } finally { manualSettlementRunning = false; }
}

// Combinés manuels : publication, accès et achats individuels.
app.get('/api/manual-combinations', async (req, res) => {
  try {
    const uid = req.session.user?.id || 0;
    const isAdmin = !!req.session.user?.is_admin;
    const r = await pool.query(`
      SELECT c.*,
        CASE WHEN c.access_type='free' OR $2::boolean
          OR (c.access_type='vip' AND EXISTS(SELECT 1 FROM users u WHERE u.id=$1 AND u.premium_until>NOW()))
          OR EXISTS(SELECT 1 FROM manual_combination_unlocks x WHERE x.user_id=$1 AND x.combination_id=c.id)
          THEN TRUE ELSE FALSE END AS unlocked
      FROM manual_combinations c
      ORDER BY c.id DESC
      LIMIT 200
    `, [uid, isAdmin]);
    res.json({ combinations: r.rows.map(c => ({...c, id:Number(c.id), content:c.unlocked ? c.content : null})) });
  } catch (error) {
    console.error('Chargement combinés manuels:', error);
    res.status(500).json({ error: 'Impossible de charger les combinés.' });
  }
});

app.post('/api/manual-combinations/:id/unlock', user, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({error:'Combiné invalide.'});
    await client.query('BEGIN');
    const combo = await client.query("SELECT * FROM manual_combinations WHERE id=$1 FOR UPDATE", [id]);
    if (!combo.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Combiné introuvable.'}); }
    if (combo.rows[0].access_type !== 'paid') {
      await client.query('ROLLBACK');
      return res.status(400).json({error:'Ce combiné ne se débloque pas avec des crédits.'});
    }
    const already = await client.query('SELECT 1 FROM manual_combination_unlocks WHERE user_id=$1 AND combination_id=$2', [req.session.user.id,id]);
    if (already.rowCount) { await client.query('COMMIT'); return res.json({ok:true}); }
    const cost = Math.max(1, Number(combo.rows[0].price_credits) || 1);
    const debit = await client.query('UPDATE users SET credits=credits-$1 WHERE id=$2 AND credits >= $1', [cost,req.session.user.id]);
    if (!debit.rowCount) { await client.query('ROLLBACK'); return res.status(400).json({error:`Crédit insuffisant. Ce combiné coûte ${cost} crédit(s).`}); }
    await client.query(
      'INSERT INTO manual_combination_unlocks(user_id,combination_id,credits_spent) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [req.session.user.id,id,cost]
    );
    await client.query('COMMIT');
    res.json({ok:true});
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Déblocage combiné manuel:',error);
    res.status(500).json({error:'Impossible de débloquer ce combiné.'});
  } finally { client.release(); }
});

app.post('/api/admin/settlement/refresh', admin, async (req,res) => {
  try {
    const [tickets, combinations] = await Promise.all([
      settleAutomaticTickets(),
      settleManualCombinations()
    ]);
    res.json({
      ok:true,
      tickets:{checked:tickets.checked,settled:tickets.settled},
      combinations:{checked:combinations.checked,settled:combinations.settled},
      checkedAt:new Date().toISOString()
    });
  } catch(error) {
    console.error('Actualisation manuelle des règlements:', error);
    res.status(500).json({error:'Impossible d’actualiser les résultats pour le moment.'});
  }
});

app.get('/api/admin/manual-combinations', admin, async (req,res) => {
  try {
    const r = await pool.query('SELECT * FROM manual_combinations ORDER BY id DESC LIMIT 300');
    res.json({combinations:r.rows.map(c=>({...c,id:Number(c.id)}))});
  } catch(error) {
    console.error('Admin combinés manuels:',error);
    res.status(500).json({error:'Impossible de charger les combinés manuels.'});
  }
});

app.post('/api/admin/manual-combinations', admin, async (req,res) => {
  try {
    const title=String(req.body.title||'').trim().slice(0,160);
    const content=String(req.body.content||'').trim().slice(0,20000);
    const odds=Number(req.body.total_odds);
    const access=String(req.body.access_type||'free');
    const price=Math.max(1,Math.min(10000,Math.floor(Number(req.body.price_credits)||1)));
    if(!content) return res.status(400).json({error:'Collez le contenu complet du combiné.'});
    if(!Number.isFinite(odds)||odds<1||odds>100000) return res.status(400).json({error:'Saisissez une cote totale valide.'});
    if(!['free','vip','paid'].includes(access)) return res.status(400).json({error:'Type d’accès invalide.'});
    const selections = await extractManualCouponSelections(content);
    const r=await pool.query(
      'INSERT INTO manual_combinations(title,content,total_odds,access_type,price_credits,selections) VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING id',
      [title,content,odds,access,price,JSON.stringify(selections)]
    );
    res.json({ok:true,id:Number(r.rows[0].id),auto_detection:selections.length?'selections_extracted':'manual_review_required',detected_selections:selections.length});
  } catch(error) {
    console.error('Publication combiné manuel:',error);
    res.status(500).json({error:'Impossible de publier le combiné.'});
  }
});

app.put('/api/admin/manual-combinations/:id', admin, async (req,res) => {
  try {
    const id=Number(req.params.id);
    const title=String(req.body.title||'').trim().slice(0,160);
    const content=String(req.body.content||'').trim().slice(0,20000);
    const odds=Number(req.body.total_odds);
    const access=String(req.body.access_type||'free');
    const price=Math.max(1,Math.min(10000,Math.floor(Number(req.body.price_credits)||1)));
    if(!Number.isSafeInteger(id)||id<=0||!content) return res.status(400).json({error:'Données du combiné invalides.'});
    if(!Number.isFinite(odds)||odds<1||odds>100000) return res.status(400).json({error:'Saisissez une cote totale valide.'});
    if(!['free','vip','paid'].includes(access)) return res.status(400).json({error:'Type d’accès invalide.'});
    const selections = await extractManualCouponSelections(content);
    const r=await pool.query(
      `UPDATE manual_combinations SET title=$1,content=$2,total_odds=$3,access_type=$4,price_credits=$5,selections=$6::jsonb,updated_at=NOW() WHERE id=$7`,
      [title,content,odds,access,price,JSON.stringify(selections),id]
    );
    if(!r.rowCount) return res.status(404).json({error:'Combiné introuvable.'});
    res.json({ok:true});
  } catch(error) {
    console.error('Modification combiné manuel:',error);
    res.status(500).json({error:'Impossible de modifier le combiné.'});
  }
});

app.post('/api/admin/manual-combinations/:id/result', admin, async (req,res) => {
  try {
    const result=String(req.body.result_status||'');
    if(!['pending','won','lost'].includes(result)) return res.status(400).json({error:'Résultat invalide.'});
    const r=await pool.query('UPDATE manual_combinations SET result_status=$1,updated_at=NOW() WHERE id=$2',[result,Number(req.params.id)]);
    if(!r.rowCount) return res.status(404).json({error:'Combiné introuvable.'});
    res.json({ok:true});
  } catch(error) {
    console.error('Résultat combiné manuel:',error);
    res.status(500).json({error:'Impossible de mettre à jour le résultat.'});
  }
});

app.delete('/api/admin/manual-combinations/:id', admin, async (req,res) => {
  try {
    const r=await pool.query('DELETE FROM manual_combinations WHERE id=$1',[Number(req.params.id)]);
    if(!r.rowCount) return res.status(404).json({error:'Combiné introuvable.'});
    res.json({ok:true});
  } catch(error) {
    console.error('Suppression combiné manuel:',error);
    res.status(500).json({error:'Impossible de supprimer le combiné.'});
  }
});

// Historique des coupons effectivement payés avec des crédits.
// Les accès inclus dans un abonnement VIP et les anciennes lignes non classifiables sont exclus.
app.get('/api/admin/coupon-purchases', admin, async (req,res) => {
  try {
    const [purchases, summary] = await Promise.all([
      pool.query(`
        SELECT * FROM (
          SELECT 'Pronostic Premium'::text AS coupon_type,
            t.id AS coupon_id,
            COALESCE(t.prediction, t.home || ' - ' || t.away) AS coupon_name,
            u.name AS user_name, u.email AS user_email,
            x.credits_spent, x.created_at AS purchased_at
          FROM unlocks x
          JOIN users u ON u.id=x.user_id
          JOIN tickets t ON t.id=x.ticket_id
          WHERE x.access_type='credits'
          UNION ALL
          SELECT 'Combiné manuel'::text AS coupon_type,
            c.id AS coupon_id, COALESCE(NULLIF(c.title,''),'Combiné #'||c.id) AS coupon_name,
            u.name AS user_name, u.email AS user_email,
            x.credits_spent, x.created_at AS purchased_at
          FROM manual_combination_unlocks x
          JOIN users u ON u.id=x.user_id
          JOIN manual_combinations c ON c.id=x.combination_id
        ) purchases
        ORDER BY purchased_at DESC
        LIMIT 500
      `),
      pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM unlocks WHERE access_type='credits') +
          (SELECT COUNT(*)::int FROM manual_combination_unlocks) AS total_purchases,
          (SELECT COALESCE(SUM(credits_spent),0)::int FROM unlocks WHERE access_type='credits') +
          (SELECT COALESCE(SUM(credits_spent),0)::int FROM manual_combination_unlocks) AS total_credits,
          (SELECT COUNT(*)::int FROM unlocks WHERE access_type='legacy') AS legacy_unclassified
      `)
    ]);
    res.json({purchases:purchases.rows,summary:summary.rows[0]});
  } catch(error) {
    console.error('Historique achats coupons:',error);
    res.status(500).json({error:'Impossible de charger les acheteurs de coupons.'});
  }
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

app.all('/api/*', (req,res) => res.status(404).json({error:'Route API introuvable.'}));

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

(async () => {
  try {
    await initDatabase();
    // Règlement des tickets via les sources de résultats disponibles.
    setTimeout(async () => { await settleAutomaticTickets().catch(err => console.error('Règlement tickets:', err)); await settleManualCombinations().catch(err => console.error('Règlement coupons manuels:', err)); }, 60000);
    const settlementTimer = setInterval(async () => { await settleAutomaticTickets().catch(err => console.error('Règlement tickets:', err)); await settleManualCombinations().catch(err => console.error('Règlement coupons manuels:', err)); }, 5 * 60 * 1000);
    settlementTimer.unref?.();
    // Le moteur collecte les fournisseurs configurés en parallèle.
    if (process.env.AUTO_PUBLISH_ENABLED !== 'false') {
      setTimeout(() => runAutomaticPredictionEngine().catch(err => console.error('Moteur classique:',err)), 15000);
      autoEngineTimer = setInterval(() => runAutomaticPredictionEngine().catch(err => console.error('Moteur classique:',err)), 15 * 60 * 1000);
      autoEngineTimer.unref?.();
    }
    // Moteur tennis : analyse automatique des rencontres du jour, quota séparé du football.
    if (process.env.TENNIS_AUTO_ANALYSIS_ENABLED !== 'false') {
      setTimeout(() => runTennisIntelligenceAnalysis().catch(err => console.error('Moteur tennis:',err)), 30000);
      const tennisEngineTimer=setInterval(() => runTennisIntelligenceAnalysis().catch(err => console.error('Moteur tennis:',err)), 15*60*1000);
      tennisEngineTimer.unref?.();
    }
    // La montante vérifie à nouveau les calendriers toutes les 15 minutes tant qu'elle est activée.
    setTimeout(() => runAutomaticMontanteEngine().catch(err => console.error('Montantes VIP:',err)), 20000);
    const montanteTimer=setInterval(() => runAutomaticMontanteEngine().catch(err => console.error('Montantes VIP:',err)), 15*60*1000);
    montanteTimer.unref?.();
    app.listen(PORT, () => console.log(`DICTATEUR PRONOS démarré sur le port ${PORT} avec PostgreSQL.`));
  } catch (error) {
    console.error('Échec de démarrage / initialisation PostgreSQL :', error.message);
    process.exit(1);
  }
})();

process.on('SIGTERM', async () => { await pool.end(); process.exit(0); });
