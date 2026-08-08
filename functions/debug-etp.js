const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  // Leer los streams recientes (últimos 120 días)
  const streams = await db.collection(`users/${UID}/streams`).get();
  console.log('Total streams guardados:', streams.size);
  streams.forEach(d => {
    const s = d.data();
    // velocidad máxima sostenida aprox: mirar si tiene datos rápidos
    const vels = (s.velMs || []).filter(v => v > 0);
    const velMax = vels.length ? Math.max(...vels) : 0;
    const paceMin = velMax > 0 ? Math.round(1000 / velMax) : 0;
    console.log('  ' + s.fecha + ' | id:' + s.stravaId + ' | n:' + s.n + ' | pace más rápido puntual: ' + Math.floor(paceMin/60) + ':' + String(paceMin%60).padStart(2,'0'));
  });
  process.exit();
})();
