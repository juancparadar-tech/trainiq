const a = require('firebase-admin');
a.initializeApp({ projectId: 'runthreshold' });
const db = a.firestore();
const UID = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';
(async () => {
  const plan = (await db.doc(`users/${UID}/plan/current`).get()).data();
  console.log('ETP actual:', plan.etpSegPorKm, 's/km =', Math.floor(plan.etpSegPorKm/60)+':'+String(plan.etpSegPorKm%60).padStart(2,'0'));
  console.log('confianza:', plan.diagnosticoETP?.evidenceConfidence);
  console.log('sesgo:', plan.diagnosticoETP?.sesgoInfraestimacion);
  console.log('etpActualizadoEn:', plan.etpActualizadoEn ? new Date(plan.etpActualizadoEn).toISOString().slice(0,10) : 'nunca');
  // Historia del ledger de ETP si existe
  const led = await db.collection(`users/${UID}/etpLedger`).orderBy('at','desc').limit(8).get().catch(()=>null);
  if(led && !led.empty){
    console.log('--- Historia ETP (ledger) ---');
    led.forEach(d=>{const l=d.data();console.log(new Date(l.at).toISOString().slice(0,10),'|',l.etpAnterior,'→',l.etpNuevo,'| clase:',l.clase,'| razon:',l.razon);});
  } else console.log('(sin ledger de ETP)');
  process.exit();
})();
