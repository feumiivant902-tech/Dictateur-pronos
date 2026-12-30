DICTATEUR PRONOS — correctif ciblé du statut du moteur tennis

Fichier : server.js

Correction : après un redémarrage de Render, le statut en mémoire du moteur tennis repartait à zéro (lastRun:null, historyImported:0, upcoming:0, candidates:0), même si une analyse était bien enregistrée dans PostgreSQL. La route GET /api/admin/tennis-engine recharge maintenant ces compteurs depuis la dernière ligne de tennis_engine_runs.

Aucune table ni donnée PostgreSQL n'est supprimée ou modifiée.
Aucune API payante n'est ajoutée.
La publication reste désactivée.
Aucune modification du moteur football, des paiements ou de l'administration générale.

Déploiement : remplacer uniquement server.js par celui du ZIP, puis redéployer sur Render.
Après redémarrage, ouvrir le moteur Tennis ATP/WTA et vérifier que lastRun/compteurs correspondent à la dernière analyse enregistrée.
Ce correctif ne déclenche pas automatiquement une nouvelle analyse : utiliser ensuite le bouton d'analyse du moteur.
