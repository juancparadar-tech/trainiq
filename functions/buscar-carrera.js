const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  // El stravaId de tu carrera era 19641421009
  const st = await db.doc(`users/${UID}/streams/19641421009`).get();
  console.log('stream de tu carrera (19641421009):', st.exists ? 'EXISTE' : 'no existe');
  // Buscar la sesión del 7-ago completa
  const s = (await db.doc(`users/${UID}/sessions/2026-08-07`).get()).data();
  console.log('sesión 7-ago completa:', JSON.stringify(s).slice(0, 300));
  process.exit();
})();
