
const admin = require('firebase-admin');
admin.initializeApp({projectId:'runthreshold'});
const db = admin.firestore();
const U = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';

const FC_TRABAJO_FRAC = 0.88;
const MIN_TRABAJO_S = 12 * 60;

function detectarIntervalos(st, fcMax, etpSegKm) {
  if (!st || !st.hr || !st.velMs || !st.timeS || !fcMax) return null;
  const umbralFC = fcMax * FC_TRABAJO_FRAC;
  let segTrabajo=0, metrosTrabajo=0, tPace=0, nTrans=0, prev=false;
  const n = st.hr.length;
  for (let i=0;i<n;i++){
    const fc=st.hr[i], v=st.velMs[i];
    const dt=(i<n-1)?(st.timeS[i+1]-st.timeS[i]):(i>0?st.timeS[i]-st.timeS[i-1]:1);
    const trabajo=(typeof fc==='number'&&fc>=umbralFC);
    if(trabajo){ segTrabajo+=dt; if(typeof v==='number'&&v>0.5){metrosTrabajo+=v*dt;tPace+=dt;} }
    if(trabajo!==prev){nTrans++;prev=trabajo;}
  }
  if(segTrabajo<MIN_TRABAJO_S) return {esIntervalo:false,minTrabajo:Math.round(segTrabajo/60)};
  if(metrosTrabajo<=0) return {esIntervalo:false,razon:'sin ritmo'};
  const pace=Math.round(tPace/(metrosTrabajo/1000));
  return {esIntervalo:true,minTrabajo:Math.round(segTrabajo/60),paceTrabajoSegKm:pace,ritmoRel:etpSegKm?pace/etpSegKm:null,nTrans,umbralFC:Math.round(umbralFC)};
}

(async()=>{
  const plan=(await db.doc(`users/${U}/plan/current`).get()).data();
  const etp=plan.umbralSegPorKm||318;
  console.log('ETP actual:',etp,'('+Math.floor(etp/60)+':'+String(etp%60).padStart(2,'0')+')\n');
  const ses=await db.collection(`users/${U}/sessions`).get();
  console.log('fecha       | fam     | fcMax | minTrab | paceTrab      | ritmoRel | veredicto');
  console.log('------------|---------|-------|---------|---------------|----------|----------');
  for(const d of ses.docs){
    const s=d.data();
    if(!s.ejecucion||!s.ejecucion.stravaId) continue;
    const st=(await db.doc(`users/${U}/streams/${s.ejecucion.stravaId}`).get()).data();
    if(!st) continue;
    const fcMax=s.ejecucion.fcMax||Math.max(...st.hr);
    const r=detectarIntervalos(st,fcMax,etp);
    if(!r){ console.log(d.id,'| sin datos'); continue; }
    let verdict;
    if(!r.esIntervalo){ verdict='NO intervalo ('+r.minTrabajo+'min trab)'; }
    else{
      const rr=r.ritmoRel;
      const enVentana = rr>=0.90 && rr<=1.05;
      const pace=Math.floor(r.paceTrabajoSegKm/60)+':'+String(r.paceTrabajoSegKm%60).padStart(2,'0');
      verdict = enVentana ? '>>> CLASE C (pace trab '+pace+', '+(rr*100).toFixed(0)+'% ETP)' : 'intervalo pero ritmo fuera ventana ('+pace+', '+(rr*100).toFixed(0)+'%)';
    }
    const pt = r.esIntervalo?Math.floor(r.paceTrabajoSegKm/60)+':'+String(r.paceTrabajoSegKm%60).padStart(2,'0'):'-';
    console.log(
      d.id.padEnd(11),'|',
      (s.prescripcion&&s.prescripcion.familia||'?').padEnd(7),'|',
      String(fcMax).padEnd(5),'|',
      String(r.minTrabajo||0).padEnd(7),'|',
      pt.padEnd(13),'|',
      (r.ritmoRel?(r.ritmoRel*100).toFixed(0)+'%':'-').padEnd(8),'|',
      verdict
    );
  }
  process.exit(0);
})().catch(e=>{console.error('ERROR:',e.message);process.exit(1);});
