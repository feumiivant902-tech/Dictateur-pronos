const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const path = require('path');
require('fs').mkdirSync(path.join(__dirname, 'data'), { recursive: true });

const app = express();
// Render fonctionne derrière un proxy HTTPS : nécessaire pour les cookies de session.
app.set('trust proxy', 1);
const db = new Database(path.join(__dirname, 'data', 'dictateur.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL, credits INTEGER NOT NULL DEFAULT 0, is_admin INTEGER NOT NULL DEFAULT 0, premium_until TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS tickets(id INTEGER PRIMARY KEY, home TEXT NOT NULL, away TEXT NOT NULL, league TEXT NOT NULL, kickoff TEXT, prediction TEXT NOT NULL, analysis TEXT DEFAULT '', is_premium INTEGER DEFAULT 1, status TEXT DEFAULT 'pending', result_status TEXT DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, kind TEXT NOT NULL, quantity INTEGER NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, reference TEXT, status TEXT DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(user_id) REFERENCES users(id));
CREATE TABLE IF NOT EXISTS unlocks(user_id INTEGER NOT NULL, ticket_id INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id,ticket_id));
CREATE TABLE IF NOT EXISTS coupon_usage(user_id INTEGER NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,day));
`);
// Migrations sans perte des comptes ni des pronostics existants.
const userCols = db.prepare('PRAGMA table_info(users)').all().map(c=>c.name);
if (!userCols.includes('premium_until')) db.exec('ALTER TABLE users ADD COLUMN premium_until TEXT');
const ticketCols = db.prepare('PRAGMA table_info(tickets)').all().map(c=>c.name);
if (!ticketCols.includes('result_status')) db.exec("ALTER TABLE tickets ADD COLUMN result_status TEXT DEFAULT 'pending'");
if (!ticketCols.includes('is_montante')) db.exec('ALTER TABLE tickets ADD COLUMN is_montante INTEGER NOT NULL DEFAULT 0');

// Compte administrateur : configure ADMIN_EMAIL et ADMIN_PASSWORD dans Render.
// Si un compte administrateur existe déjà, ses identifiants sont mis à jour sans toucher aux autres comptes.
const adminEmail = (process.env.ADMIN_EMAIL || 'feumiivant902@gmail.com').trim().toLowerCase();
const adminPassword = process.env.ADMIN_PASSWORD;
const existingAdmin = db.prepare('SELECT id FROM users WHERE is_admin=1 ORDER BY id LIMIT 1').get();
const emailOwner = db.prepare('SELECT id,is_admin FROM users WHERE email=?').get(adminEmail);
if (emailOwner && (!existingAdmin || emailOwner.id !== existingAdmin.id) && !emailOwner.is_admin) {
  throw new Error('ADMIN_EMAIL est déjà utilisé par un compte utilisateur. Choisissez une adresse libre ou vérifiez le compte existant.');
}
if (existingAdmin) {
  if (adminPassword) {
    db.prepare('UPDATE users SET email=?,password=? WHERE id=?')
      .run(adminEmail, bcrypt.hashSync(adminPassword, 12), existingAdmin.id);
  } else {
    db.prepare('UPDATE users SET email=? WHERE id=?').run(adminEmail, existingAdmin.id);
  }
} else if (!emailOwner) {
  if (!adminPassword) throw new Error('Définissez ADMIN_PASSWORD dans les variables d’environnement Render.');
  db.prepare('INSERT INTO users(name,email,password,is_admin) VALUES(?,?,?,1)')
    .run('Administrateur', adminEmail, bcrypt.hashSync(adminPassword, 12));
}
const PORT = process.env.PORT || 3000;
const CREDIT_PRICE = Math.max(1, Number(process.env.CREDIT_PRICE_XAF || 500));
const WA = process.env.WHATSAPP_NUMBER || '237687433745';

const FOOTBALL_LEAGUES = [
  // Europe: premières et deuxièmes divisions + coupes continentales
  ['eng.1','Premier League'],['eng.2','Championship'],['esp.1','La Liga'],['esp.2','La Liga 2'],
  ['ger.1','Bundesliga'],['ger.2','2. Bundesliga'],['ita.1','Serie A'],['ita.2','Serie B'],
  ['fra.1','Ligue 1'],['fra.2','Ligue 2'],['por.1','Liga Portugal'],['ned.1','Eredivisie'],
  ['bel.1','Belgian Pro League'],['sco.1','Scottish Premiership'],['tur.1','Süper Lig'],
  ['uefa.champions','Ligue des champions'],['uefa.europa','Ligue Europa'],['uefa.europa.conf','Conference League'],['uefa.nations','Ligue des nations'],
  // Amériques, Afrique, Asie et Océanie
  ['usa.1','MLS'],['mex.1','Liga MX'],['bra.1','Brasileirão'],['arg.1','Liga Profesional Argentine'],
  ['col.1','Liga Colombienne'],['chi.1','Primera División Chili'],['aus.1','A-League'],['jpn.1','J-League'],
  ['kor.1','K League'],['ksa.1','Saudi Pro League'],['egy.1','Premier League Égypte'],['rsa.1','Premier Soccer League'],['uefa.euro','Euro']
];
let fixturesCache = { expires: 0, data: [] };

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '30kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'development-only-change-this-secret',
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 7*24*60*60*1000 }
}));
app.use(express.static(__dirname));
const user = (req,res,next) => req.session.user ? next() : res.status(401).json({error:'Connectez-vous.'});
const admin = (req,res,next) => req.session.user?.is_admin ? next() : res.status(403).json({error:'Accès administrateur refusé.'});

// Programme des matchs du jour : flux mondial ESPN + repli sur les championnats ciblés.
// Cache serveur de 5 minutes pour limiter les appels à la source externe.
function parseEspnEvents(json, fallbackLeague='Football') {
  return (json.events||[]).map(event => {
    const comp = event.competitions?.[0];
    const teams = comp?.competitors||[];
    const home = teams.find(t=>t.homeAway==='home')||teams[0];
    const away = teams.find(t=>t.homeAway==='away')||teams[1];
    if(!home||!away) return null;
    const status = comp?.status?.type?.shortDetail || event.status?.type?.shortDetail || 'À venir';
    const d = event.date || comp?.date || null;
    let time='';
    if(d){try{time=new Intl.DateTimeFormat('fr-FR',{timeZone:'Africa/Douala',hour:'2-digit',minute:'2-digit'}).format(new Date(d));}catch{}}
    const notes=comp?.notes||[];
    const league=event.league?.name || notes[0]?.headline || event.season?.name || json.leagues?.[0]?.name || fallbackLeague;
    return {id:String(event.id||`${league}-${d}-${home.team?.id}-${away.team?.id}`),league,home:home.team?.displayName||home.team?.name||'Équipe',away:away.team?.displayName||away.team?.name||'Équipe',date:d,time,status,dateLabel:d?new Intl.DateTimeFormat('fr-FR',{timeZone:'Africa/Douala',day:'2-digit',month:'short'}).format(new Date(d)):'',homeScore:home.score??null,awayScore:away.score??null};
  }).filter(Boolean);
}
app.get('/api/matches/today', async (req,res) => {
  if (Date.now() < fixturesCache.expires) return res.json({matches:fixturesCache.data,updatedAt:new Date().toISOString(),source:'ESPN'});
  try {
    const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Douala',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
    const date = parts.find(p=>p.type==='year').value + parts.find(p=>p.type==='month').value + parts.find(p=>p.type==='day').value;
    let matches=[];
    // Le flux mondial est interrogé en premier : il couvre plus de compétitions qu'une seule ligue.
    try {
      const response=await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${date}`,{headers:{'User-Agent':'DictateurPronos/1.0','Accept':'application/json'},signal:AbortSignal.timeout(12000)});
      if(response.ok){const json=await response.json();matches=parseEspnEvents(json,'Football international');}
    } catch(error) { console.warn('Flux mondial ESPN indisponible :',error.message); }
    // Repli si le flux mondial ne répond pas ou ne renvoie aucune rencontre.
    if(!matches.length){
      const responses=await Promise.allSettled(FOOTBALL_LEAGUES.map(async ([code,label])=>{
        const url=`https://site.api.espn.com/apis/site/v2/sports/soccer/${code}/scoreboard?dates=${date}`;
        const response=await fetch(url,{headers:{'User-Agent':'DictateurPronos/1.0','Accept':'application/json'},signal:AbortSignal.timeout(9000)});
        if(!response.ok) throw new Error(`ESPN ${response.status}`);
        const json=await response.json();
        return parseEspnEvents(json,label);
      }));
      const successfulSources=responses.filter(r=>r.status==='fulfilled').length;
      if(!successfulSources) throw new Error('Toutes les sources de calendrier sont indisponibles.');
      matches=responses.flatMap(r=>r.status==='fulfilled'?r.value:[]);
    }
    const uniqueMatches=new Map();
    for(const match of matches) uniqueMatches.set(match.id,match);
    matches=[...uniqueMatches.values()].sort((a,b)=>new Date(a.date)-new Date(b.date));
    fixturesCache={expires:Date.now()+5*60*1000,data:matches};
    res.json({matches,updatedAt:new Date().toISOString(),source:'ESPN'});
  } catch(error) {
    console.error('Erreur récupération matchs du jour:',error.message);
    res.status(502).json({error:'Programme momentanément indisponible.'});
  }
});


function doualaDay(){
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Douala',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
  return parts.find(p=>p.type==='year').value+'-'+parts.find(p=>p.type==='month').value+'-'+parts.find(p=>p.type==='day').value;
}
function couponCount(userId,day){
  return db.prepare('SELECT count FROM coupon_usage WHERE user_id=? AND day=?').get(userId,day)?.count||0;
}
app.get('/api/coupon/quota',user,(req,res)=>{
  const count=couponCount(req.session.user.id,doualaDay());
  res.json({used:count,remaining:Math.max(0,3-count),limit:3});
});
app.post('/api/coupon/analyze',user,(req,res)=>{
  const text=String(req.body.ocrText||'').trim().slice(0,8000);
  if(text.length<10)return res.status(400).json({error:'Texte de coupon insuffisant. Envoyez une capture plus nette.'});
  const day=doualaDay(),uid=req.session.user.id;
  const tx=db.transaction(()=>{
    const current=couponCount(uid,day);
    if(current>=3)return {limited:true};
    db.prepare(`INSERT INTO coupon_usage(user_id,day,count) VALUES(?,?,1)
      ON CONFLICT(user_id,day) DO UPDATE SET count=count+1`).run(uid,day);
    return {limited:false,used:current+1};
  });
  const usage=tx();
  if(usage.limited)return res.status(429).json({error:'Tu as atteint la limite de 3 analyses gratuites aujourd’hui. Reviens demain.'});
  const odds=[...text.matchAll(/(?:^|[\s:])(\d{1,2}[.,]\d{1,2})(?=$|[\s])/g)].map(m=>Number(m[1].replace(',','.'))).filter(n=>n>=1.01&&n<=100);
  const lines=text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const selectionCount=odds.length;
  let risk='INDÉTERMINÉ',reason='Les cotes n’ont pas été reconnues de façon fiable dans la capture. Vérifie le texte extrait et les sélections.';
  if(selectionCount){
    const product=odds.reduce((a,b)=>a*b,1);
    const maxOdd=Math.max(...odds);
    let score=0;
    if(selectionCount>=2)score+=1;
    if(selectionCount>=4)score+=2;
    if(selectionCount>=6)score+=2;
    if(product>=3)score+=1;
    if(product>=8)score+=2;
    if(maxOdd>=3)score+=1;
    if(score>=5){risk='ÉLEVÉ';reason='Plusieurs sélections et/ou des cotes élevées augmentent le risque cumulé. Réduire le nombre de sélections peut diminuer l’exposition, sans rendre le pari sûr.'}
    else if(score>=2){risk='MODÉRÉ';reason='Le coupon comporte un risque combiné. Chaque sélection supplémentaire peut faire échouer le ticket.'}
    else {risk='À SURVEILLER';reason='Les cotes visibles semblent moins élevées, mais une cote faible ne garantit pas le résultat.'}
    reason+=` Cotes repérées : ${odds.map(n=>n.toFixed(2)).join(', ')}. Produit indicatif des cotes reconnues : ${product.toFixed(2)}.`;
  }
  const analysis=`ANALYSE AUTOMATIQUE INDICATIVE\nRisque estimé : ${risk}\nSélections/cotes reconnues : ${selectionCount}\n${reason}\n\nLimite importante : cette version lit le texte de la capture et applique des règles simples. Elle ne consulte pas les statistiques, les compositions, les blessures ni la forme des équipes. Elle ne peut donc pas valider une sélection ni garantir un gain. Vérifie manuellement chaque match et chaque cote avant toute décision.\n\nExtrait OCR : ${lines.slice(0,12).join(' | ').slice(0,700)}`;
  res.json({ok:true,analysis,used:usage.used,remaining:Math.max(0,3-usage.used),method:'heuristique-ocr'});
});

app.post('/api/register', (req,res) => {
  const {name,email,password} = req.body;
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email||'') || (password||'').length < 8) return res.status(400).json({error:'Nom, e-mail valide et mot de passe de 8 caractères minimum requis.'});
  try {
    const info = db.prepare('INSERT INTO users(name,email,password,credits) VALUES(?,?,?,3)').run(name.trim(),email.trim().toLowerCase(),bcrypt.hashSync(password,12));
    req.session.user = {id:Number(info.lastInsertRowid),name:name.trim(),email:email.trim().toLowerCase(),is_admin:false};
    req.session.save(err => { if (err) return res.status(500).json({error:'Impossible d’ouvrir la session. Réessayez.'}); res.json({ok:true,user:req.session.user}); });
  } catch { res.status(409).json({error:'Cette adresse e-mail est déjà utilisée.'}); }
});
app.post('/api/login', (req,res) => {
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(String(req.body.email||'').trim().toLowerCase());
  if (!u || !bcrypt.compareSync(req.body.password||'',u.password)) return res.status(401).json({error:'Identifiants incorrects.'});
  req.session.user = {id:u.id,name:u.name,email:u.email,is_admin:!!u.is_admin};
  req.session.save(err => { if (err) return res.status(500).json({error:'Impossible d’ouvrir la session. Réessayez.'}); res.json({ok:true,user:req.session.user}); });
});
app.post('/api/logout',(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.get('/api/me',(req,res)=>{
  if(!req.session.user) return res.json({user:null});
  const u=db.prepare('SELECT id,name,email,credits,is_admin,premium_until,created_at FROM users WHERE id=?').get(req.session.user.id);
  res.json({user:u});
});
app.get('/api/tickets',(req,res)=>{
  const u=req.session.user;
  const rows=db.prepare(`SELECT t.*, CASE WHEN t.is_montante=1 THEN CASE WHEN ?=1 OR EXISTS(SELECT 1 FROM users pu WHERE pu.id=? AND pu.premium_until>datetime('now')) THEN 1 ELSE 0 END WHEN t.is_premium=0 OR ?=1 OR EXISTS(SELECT 1 FROM unlocks x WHERE x.user_id=? AND x.ticket_id=t.id) OR EXISTS(SELECT 1 FROM users pu WHERE pu.id=? AND pu.premium_until>datetime('now')) THEN 1 ELSE 0 END AS unlocked FROM tickets t WHERE t.status='published' AND (t.is_montante=0 OR ?=1 OR EXISTS(SELECT 1 FROM users mu WHERE mu.id=? AND mu.premium_until>datetime('now'))) ORDER BY t.id DESC`).all(u?.is_admin?1:0,u?.id||0,u?.is_admin?1:0,u?.id||0,u?.id||0,u?.is_admin?1:0,u?.id||0);
  res.json({tickets:rows.map(t=>({...t, prediction:t.unlocked?t.prediction:null,analysis:t.unlocked?t.analysis:null}))});
});
app.post('/api/payments',user,(req,res)=>{
  const {kind,quantity,method,reference}=req.body;
  const q=Math.max(1,Math.min(100,Number(quantity)||1));
  if(!['credits','subscription'].includes(kind)||!['Orange Money','MTN Mobile Money'].includes(method)) return res.status(400).json({error:'Demande de paiement invalide.'});
  const amount=kind==='credits'?q*CREDIT_PRICE:1000;
  const info=db.prepare('INSERT INTO payments(user_id,kind,quantity,amount,method,reference) VALUES(?,?,?,?,?,?)').run(req.session.user.id,kind,q,amount,method,(reference||'').slice(0,100));
  res.json({ok:true,paymentId:Number(info.lastInsertRowid),amount,whatsapp:WA,email:req.session.user.email,name:req.session.user.name});
});
app.post('/api/tickets/:id/unlock',user,(req,res)=>{
  const id=Number(req.params.id), t=db.prepare("SELECT * FROM tickets WHERE id=? AND status='published' AND is_premium=1 AND is_montante=0").get(id);
  if(!t)return res.status(404).json({error:'Ticket introuvable.'});
  const already=db.prepare('SELECT 1 FROM unlocks WHERE user_id=? AND ticket_id=?').get(req.session.user.id,id);
  if(already)return res.json({ok:true});
  const premium=db.prepare("SELECT 1 FROM users WHERE id=? AND premium_until>datetime('now')").get(req.session.user.id);
  if(!premium){const result=db.prepare('UPDATE users SET credits=credits-1 WHERE id=? AND credits>=1').run(req.session.user.id);
  if(!result.changes)return res.status(400).json({error:'Crédit insuffisant.'});}
  db.prepare('INSERT INTO unlocks(user_id,ticket_id) VALUES(?,?)').run(req.session.user.id,id);
  res.json({ok:true});
});
app.get('/api/admin/summary',admin,(req,res)=>res.json({
  users:db.prepare('SELECT COUNT(*) n FROM users WHERE is_admin=0').get().n,
  pending:db.prepare("SELECT COUNT(*) n FROM payments WHERE status='pending'").get().n,
  tickets:db.prepare('SELECT COUNT(*) n FROM tickets').get().n,
  payments:db.prepare('SELECT * FROM payments ORDER BY id DESC LIMIT 30').all()
}));
app.post('/api/admin/tickets',admin,(req,res)=>{
  const {home,away,league,kickoff,prediction,analysis,is_premium,is_montante}=req.body;
  if(!home||!away||!league||!prediction)return res.status(400).json({error:'Tous les champs obligatoires doivent être remplis.'});
  const montante=!!is_montante;
  const info=db.prepare('INSERT INTO tickets(home,away,league,kickoff,prediction,analysis,is_premium,is_montante,status) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(String(home).trim(),String(away).trim(),String(league).trim(),kickoff||null,String(prediction).trim(),analysis||'',montante?1:(is_premium?1:0),montante?1:0,'published');
  res.json({ok:true,id:Number(info.lastInsertRowid)});
});
app.get('/api/admin/tickets',admin,(req,res)=>res.json({tickets:db.prepare("SELECT id,home,away,league,kickoff,is_premium,is_montante,result_status FROM tickets WHERE status='published' ORDER BY id DESC").all()}));
app.post('/api/admin/tickets/:id/result',admin,(req,res)=>{
  const result=req.body.result_status;
  if(!['pending','won','lost'].includes(result)) return res.status(400).json({error:'Résultat invalide.'});
  const info=db.prepare("UPDATE tickets SET result_status=? WHERE id=? AND status='published'").run(result,Number(req.params.id));
  if(!info.changes) return res.status(404).json({error:'Pronostic introuvable.'});
  res.json({ok:true});
});
app.post('/api/admin/users/grant',admin,(req,res)=>{
  const email=String(req.body.email||'').trim().toLowerCase();
  const credits=Math.max(0,Math.min(10000,Number(req.body.credits)||0));
  const subscriptionDays=Math.max(0,Math.min(3650,Number(req.body.subscription_days)||0));
  const u=db.prepare('SELECT id FROM users WHERE email=? AND is_admin=0').get(email);
  if(!u) return res.status(404).json({error:'Aucun utilisateur trouvé avec cet e-mail.'});
  if(!credits && !subscriptionDays) return res.status(400).json({error:'Indiquez des crédits ou une durée Premium.'});
  const tx=db.transaction(()=>{
    if(credits) db.prepare('UPDATE users SET credits=credits+? WHERE id=?').run(credits,u.id);
    if(subscriptionDays) db.prepare("UPDATE users SET premium_until=CASE WHEN premium_until IS NOT NULL AND premium_until>datetime('now') THEN datetime(premium_until, '+'||?||' days') ELSE datetime('now', '+'||?||' days') END WHERE id=?").run(subscriptionDays,subscriptionDays,u.id);
  }); tx();
  res.json({ok:true});
});
// Outils supplémentaires pour l'administration (routes ajoutées sans remplacer les routes existantes).
app.get('/api/admin/users',admin,(req,res)=>{
  const users=db.prepare('SELECT id,name,email,credits,is_admin,premium_until,created_at FROM users WHERE is_admin=0 ORDER BY id DESC').all();
  res.json({users});
});
app.get('/api/admin/payments',admin,(req,res)=>{
  const payments=db.prepare(`SELECT p.*,u.name AS user_name,u.email AS user_email
    FROM payments p LEFT JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 200`).all();
  res.json({payments});
});
app.delete('/api/admin/tickets/:id',admin,(req,res)=>{db.prepare('DELETE FROM tickets WHERE id=?').run(Number(req.params.id));res.json({ok:true});});
app.post('/api/admin/payments/:id/approve',admin,(req,res)=>{
  // Marquer la demande comme traitée uniquement : aucun crédit/Premium n'est attribué ici.
  const info=db.prepare("UPDATE payments SET status='approved' WHERE id=? AND status='pending'").run(Number(req.params.id));
  if(!info.changes)return res.status(404).json({error:'Demande en attente introuvable.'});
  res.json({ok:true});
});
app.post('/api/admin/payments/:id/reject',admin,(req,res)=>{
  db.prepare("UPDATE payments SET status='rejected' WHERE id=? AND status='pending'").run(Number(req.params.id));res.json({ok:true});
});
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'index.html')));
app.listen(PORT,()=>console.log(`DICTATEUR PRONOS démarré sur le port ${PORT}`));
