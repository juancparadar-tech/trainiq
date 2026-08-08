const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  const { mejoresEsfuerzosDeActividad, consolidarMejores } = require('./lib/cs');
  const streams = await db.collection(`users/${UID}/streams`).get();
  let todos = [];
  streams.forEach(d => {
    const s = d.data();
    const esf = mejoresEsfuerzosDeActividad(s, s.stravaId, s.fecha);
    todos = todos.concat(esf);
  });
  const best = consolidarMejores(todos);
  console.log('Mejores esfuerzos por duración (los que alimentan el ETP):');
  for (const [durS, e] of [...best.entries()].sort((a,b)=>a[0]-b[0])) {
    const pace = Math.round(1000 / e.velMediaMs);
    console.log('  ' + (durS/60) + 'min → ' + Math.floor(pace/60) + ':' + String(pace%60).padStart(2,'0') + '/km | FC:' + (e.fcMedia||'?') + ' | día:' + e.day);
  }
  process.exit();
})();
