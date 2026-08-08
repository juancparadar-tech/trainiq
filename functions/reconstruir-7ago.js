const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  const ejecucion = {
    stravaId: '19641421009',
    fechaReal: '2026-08-07',
    distanciaM: 7239,
    movingTimeS: 2821,
    paceMedioSegKm: 390,
    fcMedia: 152,
    fcMax: 181,
    elevacionM: 14,
    relativeEffort: 111,
    tieneStreams: true,
    detectadaEn: Date.now(),
    distribZonas: { Z1: 32, Z2: 240, Z3: 264, Z4: 316, Z5: 148 },
  };
  await db.doc(`users/${UID}/sessions/2026-08-07`).set({
    fecha: '2026-08-07',
    motor: 'v3',
    estado: 'ejecutada',
    ejecucion,
    // Como no matchea prescripción del plan actual (quedó fuera de rango),
    // se muestra como carrera libre en el historial.
    prescripcion: {
      familia: 'facil',
      titulo: 'Carrera libre',
      nombre: 'Carrera libre',
      duracionMin: Math.round(2821 / 60),
      zona: 'Z3',
    },
  }, { merge: true });
  const s = (await db.doc(`users/${UID}/sessions/2026-08-07`).get()).data();
  console.log('RECUPERADA → estado:', s.estado, '| titulo:', s.prescripcion?.titulo, '| ejecucion:', s.ejecucion ? 'SÍ ('+s.ejecucion.distanciaM+'m, '+Math.round(s.ejecucion.movingTimeS/60)+'min)' : 'no');
  process.exit();
})();
