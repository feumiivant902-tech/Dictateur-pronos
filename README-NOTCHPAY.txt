DICTATEUR PRONOS — intégration Notch Pay Sandbox

Variables Render requises :
- NOTCHPAY_PUBLIC_KEY
- NOTCHPAY_PRIVATE_KEY
- NOTCHPAY_HASH_KEY

Configurer dans Notch Pay > Développeurs > Webhooks cet endpoint :
https://dictateur-pronos.onrender.com/api/webhooks/notchpay

Le webhook doit transmettre l'en-tête x-notch-signature. L'application vérifie la signature HMAC SHA-256 puis relit le statut de transaction depuis l'API Notch Pay avant d'attribuer les crédits ou les 7 jours Premium. Les doublons sont ignorés grâce au verrouillage transactionnel PostgreSQL.

Le site est configuré ici pour le mode Sandbox/test. Ne remplacez les clés de test par les clés Live qu'après validation du compte marchand et des tests.
