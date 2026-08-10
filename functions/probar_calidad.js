
const admin = require('firebase-admin');
admin.initializeApp({projectId:'runthreshold'});
const db = admin.firestore();
const U = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';

// FIRMADO: deteccion de calidad por distribucion de ritmo (no FC).
//  - es calidad si >=15% del tiempo a ritmo <= ETP*1.05
//  - el ETP se alimenta del p25 del ritmo (ritmo del cuartil mas rapido)
//  - clase C, limite tempo
const FRAC_TIEMPO_MIN = 0.15;
const VENTANA_UMBRAL = 1.05;

function paceStats(st){
  const v=st.velMs;
  const paces=[];
  for(let i=0;i<v.length;i++){ if(typeof v[i]==='number'&&v[i]>0.5){const p=1000/v[i]; if(p<900) paces.push(p);} }
  if(paces.length<10) return null;
  paces.sort((a,b)=>a-b);
  const pct=q=>paces[Math.floor(paces.length*q)];
  return { p10:pct(0.10), p25:pct(0.25), mediana:pct(0.50), n:paces.length, todos:paces };
}

function esCalidad(st, etpSegKm){
  const s=paceStats(st);
  if(!s || !etpSegKm) return null;
  const umbralRitmo = etpSegKm * VENTANA_UMBRAL;
  let rapido=0;
  for(const p of s.todos){ if(p<=umbralRitmo) rapido++; }
  const frac = rapido/s.todos.length;
  return {
    esCalidad: frac >= FRAC_TIEMPO_MIN,
    fracEnUmbral: frac,
    p25: Math.round(s.p25),
    p10: Math.round(s.p10),
    mediana: Math.round(s.mediana),
  };
}

const fmt=s=>Math.floor(s/60)+':'+String(Math.round(s%60)).padStart(2,'0');

(async()=>{
  const plan=(await db.doc(`users/${U}/plan/current`).get()).data();
  const etp=plan.umbralSegPorKm||318;
  console.log('ETP actual:',etp,'('+fmt(etp)+')  | ventana umbral <= '+fmt(etp*VENTANA_UMBRAL)+'\n');
  const ses=await db.collection(`users/${U}/sessions`).get();
  console.log('fecha       | fam     | %umbral | p25(ETP est) | mediana | veredicto');
  console.log('------------|---------|---------|--------------|---------|----------');
  const etpsEstimados=[];
  for(const d of ses.docs){
    const s=d.data();
    if(!s.ejecucion||!s.ejecucion.stravaId) continue;
    const st=(await db.doc(`users/${U}/streams/${s.ejecucion.stravaId}`).get()).data();
    if(!st) continue;
    const r=esCalidad(st,etp);
    if(!r){ console.log(d.id,'| sin datos suficientes'); continue; }
    const verdict = r.esCalidad ? '>>> CALIDAD (clase C, ETP~'+fmt(r.p25)+')' : 'rodaje (D)';
    if(r.esCalidad) etpsEstimados.push(r.p25);
    console.log(
      d.id.padEnd(11),'|',
      (s.prescripcion&&s.prescripcion.familia||'?').padEnd(7),'|',
      (r.fracEnUmbral*100).toFixed(0).padStart(6)+'%','|',
      fmt(r.p25).padEnd(12),'|',
      fmt(r.mediana).padEnd(7),'|',
      verdict
    );
  }
  if(etpsEstimados.length){
    etpsEstimados.sort((a,b)=>a-b);
    const mediana=etpsEstimados[Math.floor(etpsEstimados.length/2)];
    console.log('\n=== ETP sugerido por las sesiones de CALIDAD ===');
    console.log('sesiones calidad:',etpsEstimados.length,'| ETPs (p25):',etpsEstimados.map(fmt).join(', '));
    console.log('mediana de esos ETPs:',fmt(mediana),'| ETP actual:',fmt(etp));
  } else {
    console.log('\nNinguna sesion clasifico como calidad.');
  }
  process.exit(0);
})().catch(e=>{console.error('ERROR:',e.message);process.exit(1);});
