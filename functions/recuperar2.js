const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  // Ver estado ANTES
  const antes = (await db.doc(`users/${UID}/sessions/2026-08-07`).get()).data();
  console.log('ANTES → 7-ago:', JSON.stringify(antes));
  process.exit();
})();
