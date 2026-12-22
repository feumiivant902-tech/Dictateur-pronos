# DICTATEUR PRONOS — application web

Application Node.js/Express avec base SQLite : comptes utilisateurs, sessions, publication de pronostics, tickets Premium déverrouillés à raison d'un crédit par ticket, demandes de paiement Orange Money / MTN MoMo et validation manuelle par l'administration.

## Démarrage local

1. Installer Node.js 20 ou supérieur.
2. Copier `.env.example` vers `.env` et modifier impérativement `SESSION_SECRET`, `ADMIN_EMAIL` et `ADMIN_PASSWORD`.
3. Installer les dépendances : `npm install`
4. Démarrer : `npm start`
5. Ouvrir `http://localhost:3000`

Le premier compte administrateur est créé au premier démarrage à partir des variables `ADMIN_EMAIL` et `ADMIN_PASSWORD`. Gardez ces identifiants secrets et remplacez le mot de passe d'exemple avant tout déploiement.

## Paiements — point important

L'application crée une demande de paiement et ouvre WhatsApp pour la coordination. **Elle ne débite pas automatiquement Orange Money ou MTN MoMo.** Pour l'encaissement et la confirmation automatiques, il faut souscrire à une API/agrégateur de paiement autorisé, obtenir les identifiants marchands et configurer les webhooks côté serveur. Ne demandez jamais aux clients leur code PIN Mobile Money. En attendant, vérifiez le paiement dans le compte marchand puis validez la demande dans l'administration.

L'abonnement Premium est tarifé à 1 000 FCFA/semaine dans l'interface de vente ; l'approbation manuelle de la demande est à compléter par une gestion de date d'expiration si vous activez l'abonnement. Le déverrouillage individuel par crédits est fonctionnel.

## Déploiement public

Déployez ce dossier sur un hébergeur acceptant Node.js avec stockage disque persistant. Configurez les variables d'environnement du `.env.example`. Le fichier SQLite est enregistré dans `data/` : le stockage doit être persistant et sauvegardé. Activez HTTPS. Pour une exploitation à grande échelle, remplacez SQLite et le stockage de session local par PostgreSQL et un magasin de sessions partagé.

## Limites de cette version

- Pas de flux de données sportives automatique : les pronostics sont publiés manuellement par l'administrateur.
- Pas de paiement Mobile Money automatisé.
- Les demandes d'abonnement sont enregistrées, mais l'expiration/renouvellement automatique des abonnements doit être ajoutée avant commercialisation.
- Prévoir conditions générales, politique de confidentialité, support et conformité locale avant ouverture au public.
