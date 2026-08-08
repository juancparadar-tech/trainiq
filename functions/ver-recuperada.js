const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  const s = (await db.doc(`users/${UID}/sessions/2026-08-07`).get()).data();
  console.log('7-ago →', JSON.stringify(s).slice(0, 250));
  console.log('ejecucion:', s.ejecucion ? 'SÍ ('+s.ejecucion.distanciaM+'m)' : 'no');
  process.exit();
})();
