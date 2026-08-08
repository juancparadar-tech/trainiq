const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  // Ver el stream para recuperar los datos de la carrera
  const st = (await db.doc(`users/${UID}/streams/19641421009`).get()).data();
  console.log('stream keys:', Object.keys(st || {}));
  console.log('stream muestra:', JSON.stringify(st).slice(0, 200));
  process.exit();
})();
