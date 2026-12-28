DICTATEUR PRONOS — correctif ciblé Notch Pay

Fichiers inclus :
- server.js
- index.html

Correctif :
- Suppression du paramètre locked_channel (cm.orange / cm.mtn) lors de la création du paiement.
- Notch Pay peut ainsi proposer/détecter le canal mobile disponible sur sa page de paiement hébergée.
- Conservation de locked_currency=XAF et locked_country=CM.
- Journal d'erreur d'initialisation enrichi (code HTTP, message, code et détails), sans journaliser les clés API ni les données personnelles du client.
- Le HTML est conservé sans modification fonctionnelle.

Déploiement : remplacer les deux fichiers correspondants dans le projet puis redéployer sur Render.
Conserver les variables Render NOTCHPAY_PUBLIC_KEY, NOTCHPAY_PRIVATE_KEY et NOTCHPAY_HASH_KEY. Ne jamais les partager.

Important : ce correctif ne prouve pas que les canaux Orange Money et MTN sont activés sur le compte Notch Pay. Après déploiement, effectuer uniquement un test Sandbox avec les numéros de test fournis par Notch Pay. Ne pas effectuer de paiement réel tant que le test n'est pas concluant.
