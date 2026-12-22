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
CREATE TABLE IF NOT EXISTS credit_transactions(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, amount INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(user_id) REFERENCES users(id));
`);
// Migrations sans perte des comptes ni des pronostics existants.
const userCols = db.prepare('PRAGMA table_info(users)').all().map(c=>c.name);
if (!userCols.includes('premium_until')) db.exec('ALTER TABLE users ADD COLUMN premium_until TEXT');
const ticketCols = db.prepare('PRAGMA table_info(tickets)').all().map(c=>c.name);
if (!ticketCols.includes('result_status')) db.exec("ALTER TABLE tickets ADD COLUMN result_status TEXT DEFAULT 'pending'");

// Compte administrateur : configure ADMIN_EMAIL et ADMIN_PASSWORD dans Render.
// Si un compte administrateur existe déjà, ses identifiants sont mis à jour sans toucher aux autres comptes.
const adminEmail = (process.env.ADMIN_EMAIL || 'feumiivant902@gmail.com').trim().toLowerCase();
// Le mot de passe configuré dans Render reste prioritaire. Le mot de passe historique
// sert uniquement à recréer le compte admin si la base ne contient plus aucun admin.
const configuredAdminPassword = process.env.ADMIN_PASSWORD;
const existingAdmin = db.prepare('SELECT id FROM users WHERE is_admin=1 ORDER BY id LIMIT 1').get();
const emailOwner = db.prepare('SELECT id,is_admin FROM users WHERE email=?').get(adminEmail);
if (emailOwner && (!existingAdmin || emailOwner.id !== existingAdmin.id) && !emailOwner.is_admin) {
  throw new Error('ADMIN_EMAIL est déjà utilisé par un compte utilisateur. Choisissez une adresse libre ou vérifiez le compte existant.');
}
if (existingAdmin) {
  // Ne jamais écraser le mot de passe existant lors d'un redéploiement sans variable secrète.
  if (configuredAdminPassword) {
    db.prepare('UPDATE users SET email=?,password=? WHERE id=?')
      .run(adminEmail, bcrypt.hashSync(configuredAdminPassword, 12), existingAdmin.id);
  } else {
    db.prepare('UPDATE users SET email=? WHERE id=?').run(adminEmail, existingAdmin.id);
  }
} else if (!emailOwner) {
  // Reprise du compte administrateur historique si la base est vide.
  const initialAdminPassword = configuredAdminPassword || 'feumi2007@AB';
  db.prepare('INSERT INTO users(name,email,password,is_admin) VALUES(?,?,?,1)')
    .run('Administrateur', adminEmail, bcrypt.hashSync(initialAdminPassword, 12));
}
const PORT = process.env.PORT || 3000;
const CREDIT_PRICE = Math.max(1, Number(process.env.CREDIT_PRICE_XAF || 500));
const WA = process.env.WHATSAPP_NUMBER || '237687433745';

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

app.post('/api/register', (req,res) => {
  const {name,email,password} = req.body;
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email||'') || (password||'').length < 8) return res.status(400).json({error:'Nom, e-mail valide et mot de passe de 8 caractères minimum requis.'});
  try {
    const info = db.prepare('INSERT INTO users(name,email,password,credits) VALUES(?,?,?,3)').run(name.trim(),email.trim().toLowerCase(),bcrypt.hashSync(password,12));
    db.prepare('INSERT INTO credit_transactions(user_id,amount,reason) VALUES(?,?,?)').run(Number(info.lastInsertRowid),3,'Bonus de bienvenue');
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
  const u=db.prepare('SELECT id,name,email,credits,is_admin,premium_until FROM users WHERE id=?').get(req.session.user.id);
  res.json({user:u});
});
app.get('/api/tickets',(req,res)=>{
  const u=req.session.user;
  const rows=db.prepare(`SELECT t.*, CASE WHEN t.is_premium=0 OR ?=1 OR EXISTS(SELECT 1 FROM unlocks x WHERE x.user_id=? AND x.ticket_id=t.id) OR EXISTS(SELECT 1 FROM users pu WHERE pu.id=? AND pu.premium_until>datetime('now')) THEN 1 ELSE 0 END AS unlocked FROM tickets t WHERE t.status='published' ORDER BY t.id DESC`).all(u?.is_admin?1:0,u?.id||0,u?.id||0);
  res.json({tickets:rows.map(t=>({...t, prediction:t.unlocked?t.prediction:null,analysis:t.unlocked?t.analysis:null}))});
});
app.get('/api/history',user,(req,res)=>{
  const id=req.session.user.id;
  const credits=db.prepare('SELECT amount,reason,created_at FROM credit_transactions WHERE user_id=? ORDER BY id DESC LIMIT 100').all(id);
  const payments=db.prepare('SELECT id,kind,quantity,amount,method,status,created_at FROM payments WHERE user_id=? ORDER BY id DESC LIMIT 50').all(id);
  const unlocked=db.prepare(`SELECT t.id,t.home,t.away,t.league,t.kickoff,t.is_premium,x.created_at FROM unlocks x JOIN tickets t ON t.id=x.ticket_id WHERE x.user_id=? ORDER BY x.created_at DESC LIMIT 50`).all(id);
  res.json({credits,payments,unlocked});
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
  const id=Number(req.params.id), t=db.prepare("SELECT * FROM tickets WHERE id=? AND status='published' AND is_premium=1").get(id);
  if(!t)return res.status(404).json({error:'Ticket introuvable.'});
  const already=db.prepare('SELECT 1 FROM unlocks WHERE user_id=? AND ticket_id=?').get(req.session.user.id,id);
  if(already)return res.json({ok:true});
  const premium=db.prepare("SELECT 1 FROM users WHERE id=? AND premium_until>datetime('now')").get(req.session.user.id);
  const apply=db.transaction(()=>{
    if(!premium){const result=db.prepare('UPDATE users SET credits=credits-1 WHERE id=? AND credits>=1').run(req.session.user.id);
      if(!result.changes) throw new Error('Crédit insuffisant.');
      db.prepare('INSERT INTO credit_transactions(user_id,amount,reason) VALUES(?,?,?)').run(req.session.user.id,-1,'Déblocage du ticket #'+id);
    }
    db.prepare('INSERT INTO unlocks(user_id,ticket_id) VALUES(?,?)').run(req.session.user.id,id);
  });
  try { apply(); } catch(e) { return res.status(400).json({error:e.message||'Impossible de débloquer ce ticket.'}); }
  res.json({ok:true});
});
app.get('/api/admin/summary',admin,(req,res)=>res.json({
  users:db.prepare('SELECT COUNT(*) n FROM users WHERE is_admin=0').get().n,
  pending:db.prepare("SELECT COUNT(*) n FROM payments WHERE status='pending'").get().n,
  tickets:db.prepare('SELECT COUNT(*) n FROM tickets').get().n,
  payments:db.prepare('SELECT p.*,u.name,u.email FROM payments p JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 100').all()
}));
app.post('/api/admin/tickets',admin,(req,res)=>{
  const {home,away,league,kickoff,prediction,analysis,is_premium}=req.body;
  if(!home||!away||!league||!prediction)return res.status(400).json({error:'Tous les champs obligatoires doivent être remplis.'});
  const info=db.prepare('INSERT INTO tickets(home,away,league,kickoff,prediction,analysis,is_premium,status) VALUES(?,?,?,?,?,?,?,?)')
    .run(home,away,league,kickoff||null,prediction,analysis||'',is_premium?1:0,'published');
  res.json({ok:true,id:Number(info.lastInsertRowid)});
});
app.get('/api/admin/tickets',admin,(req,res)=>res.json({tickets:db.prepare("SELECT id,home,away,league,kickoff,is_premium,result_status FROM tickets WHERE status='published' ORDER BY id DESC").all()}));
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
    if(credits) { db.prepare('UPDATE users SET credits=credits+? WHERE id=?').run(credits,u.id); db.prepare('INSERT INTO credit_transactions(user_id,amount,reason) VALUES(?,?,?)').run(u.id,credits,'Attribution manuelle par administrateur'); }
    if(subscriptionDays) db.prepare("UPDATE users SET premium_until=CASE WHEN premium_until IS NOT NULL AND premium_until>datetime('now') THEN datetime(premium_until, '+'||?||' days') ELSE datetime('now', '+'||?||' days') END WHERE id=?").run(subscriptionDays,subscriptionDays,u.id);
  }); tx();
  res.json({ok:true});
});
app.delete('/api/admin/tickets/:id',admin,(req,res)=>{db.prepare('DELETE FROM tickets WHERE id=?').run(Number(req.params.id));res.json({ok:true});});
app.post('/api/admin/payments/:id/approve',admin,(req,res)=>{
  const p=db.prepare("SELECT * FROM payments WHERE id=? AND status='pending'").get(Number(req.params.id));
  if(!p)return res.status(404).json({error:'Paiement en attente introuvable.'});
  const apply=db.transaction(()=>{
    if(p.kind==='credits') {
      db.prepare('UPDATE users SET credits=credits+? WHERE id=?').run(p.quantity,p.user_id);
      db.prepare('INSERT INTO credit_transactions(user_id,amount,reason) VALUES(?,?,?)').run(p.user_id,p.quantity,'Achat de crédits - demande #'+p.id);
    } else if(p.kind==='subscription') {
      db.prepare("UPDATE users SET premium_until=CASE WHEN premium_until IS NOT NULL AND premium_until>datetime('now') THEN datetime(premium_until, '+7 days') ELSE datetime('now', '+7 days') END WHERE id=?").run(p.user_id);
    }
    db.prepare("UPDATE payments SET status='approved' WHERE id=?").run(p.id);
  }); apply(); res.json({ok:true});
});
app.post('/api/admin/payments/:id/reject',admin,(req,res)=>{
  db.prepare("UPDATE payments SET status='rejected' WHERE id=? AND status='pending'").run(Number(req.params.id));res.json({ok:true});
});
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'index.html')));
app.listen(PORT,()=>console.log(`DICTATEUR PRONOS démarré sur le port ${PORT}`));
