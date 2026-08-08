const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
(async () => {
  const ref = db.doc('users/QSeXR7tOXSRL5NUcg8W607w9EKe2/sessions/2026-08-07');
  await ref.set({ estado: 'ejecutada' }, { merge: true });
  const s = (await ref.get()).data();
  console.log('estado ahora:', s.estado, '| ejecucion:', s.ejecucion ? 'SÍ' : 'no');
  console.log('✓ tu carrera de hoy ya cuenta como ejecutada');
  process.exit();
})();
