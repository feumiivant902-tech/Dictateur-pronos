DICTATEUR PRONOS — MOTEUR 80/20
================================

Fichiers inclus :
- server.js
- index.html
- package.json

CHANGEMENTS
-----------
1. Toutes les probabilités des marchés du moteur utilisent la règle :
   - 80 % : estimation indépendante DICTATEUR PRONOS, calculée à partir des
     moyennes de buts marqués/encaissés des équipes et d'un modèle de Poisson.
   - 20 % : probabilité implicite des cotes bookmaker, normalisée sur les
     issues du même marché afin de retirer la marge du bookmaker lorsque
     les issues opposées sont disponibles.

2. Marchés couverts par le moteur :
   - 1 / N / 2 et double chance lorsque les cotes correspondantes existent.
   - Plus/Moins de 0,5 ; 1,5 ; 2,5 ; 3,5 ; 4,5 buts.
   - Les deux équipes marquent : Oui / Non.

3. Aucun pourcentage final n'est généré si le modèle indépendant ne dispose
   pas d'au moins 3 matchs récents par équipe, ou si aucune cote réelle
   exploitable n'est disponible pour le marché.

4. Les cotes inférieures à 1,20 sont écartées. Les cotes réelles et le nom
   du bookmaker restent affichés.

5. Le règlement automatique prend maintenant en charge les lignes 0,5 et 4,5
   buts. La récupération des tickets à régler inclut aussi les noms d'équipes
   et le championnat nécessaires à l'apprentissage progressif.

IMPORTANT
--------
- Les probabilités restent des estimations statistiques, jamais des garanties.
- La règle 80/20 ne signifie pas que les résultats sont prévisibles avec certitude.
- Les données historiques commencent à alimenter la mémoire au fil des nouveaux
  tickets automatiques réglés ; les anciens tickets ne sont pas importés.
- Aucune variable d'environnement ni nouvelle clé API n'est nécessaire.
- Les modifications de base de données existantes ne sont pas supprimées.
- Les fichiers ont passé les vérifications de syntaxe Node.js et du script HTML.
  Il n'y a pas eu de test de bout en bout avec la base PostgreSQL de production.

DÉPLOIEMENT
-----------
Remplacer les trois fichiers du projet par ceux de ce dossier dans le dépôt
GitHub relié à Render, puis lancer un nouveau déploiement.
Ne pas supprimer la base de données et ne pas modifier les variables secrètes.
