const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  const s = (await db.doc(`users/${UID}/sessions/2026-08-07`).get()).data();
  if (!s) { console.log('7-ago NO existe'); process.exit(); }
  console.log('7-ago → estado:', s.estado, '| titulo:', s.prescripcion?.titulo, '| ejecucion:', s.ejecucion ? 'SÍ ('+s.ejecucion.distanciaM+'m)' : 'no', '| semanaIdx:', s.semanaIdx);
  // ¿Hay una actividad huérfana en actividades?
  const act = await db.collection(`users/${UID}/actividades`).where('fecha','==','2026-08-07').get();
  console.log('actividades sueltas 7-ago:', act.size);
  process.exit();
})();
