
const admin = require('firebase-admin');
admin.initializeApp({projectId:'runthreshold'});
const db = admin.firestore();
const { analizarSesion } = require('./lib/motorSesiones');
const U = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';

(async()=>{
  // ETP actual del plan
  const plan = (await db.doc(`users/${U}/plan/current`).get()).data();
  const etpActual = plan.umbralSegPorKm || plan.etpSegPorKm || null;
  console.log('ETP actual:', etpActual, '('+Math.floor(etpActual/60)+':'+String(etpActual%60).padStart(2,'0')+'/km)\n');

  const ses = await db.collection(`users/${U}/sessions`).get();
  const filas = [];
  for(const d of ses.docs){
    const s = d.data();
    if(!s.ejecucion || !s.ejecucion.stravaId) continue;
    const stDoc = await db.doc(`users/${U}/streams/${s.ejecucion.stravaId}`).get();
    if(!stDoc.exists) continue;
    const stream = stDoc.data();
    const fcMax = s.ejecucion.fcMax || Math.max(...(stream.hr||[181]));
    try{
      const res = analizarSesion(s, s.ejecucion, stream, etpActual, fcMax, null);
      const cl = res.analisis ? res.analisis.claseEvidencia : '?';
      const tipo = res.clasificacion ? res.clasificacion.tipo : '?';
      const aj = res.ajusteETP;
      const ajTxt = aj && aj.cambioSegKm ? (aj.cambioSegKm>0?'+':'')+aj.cambioSegKm+'s/km -> '+aj.nuevoEtp+'s' : 'sin ajuste';
      const evScore = res.analisis && res.analisis.evidenceScore;
      filas.push({fecha:d.id, familia:s.prescripcion&&s.prescripcion.familia, clase:cl, tipo, evScore, pace:s.ejecucion.paceMedioSegKm, fcMax, aj:ajTxt});
    }catch(e){ filas.push({fecha:d.id, error:e.message}); }
  }
  console.log('fecha       | familia | clase | tipo    | evSc | pace | fcMax | ajusteETP sugerido');
  console.log('------------|---------|-------|---------|------|------|-------|-------------------');
  for(const f of filas){
    if(f.error){ console.log(f.fecha, '| ERROR:', f.error); continue; }
    console.log(
      f.fecha.padEnd(11),'|',
      (f.familia||'?').padEnd(7),'|',
      String(f.clase||'?').padEnd(5),'|',
      (f.tipo||'?').padEnd(7),'|',
      String(f.evScore||'-').padEnd(4),'|',
      String(f.pace||'-').padEnd(4),'|',
      String(f.fcMax||'-').padEnd(5),'|',
      f.aj
    );
  }
  console.log('\n(DRY-RUN: no se escribio nada)');
  process.exit(0);
})().catch(e=>{ console.error('ERROR:', e.message, e.stack); process.exit(1); });
