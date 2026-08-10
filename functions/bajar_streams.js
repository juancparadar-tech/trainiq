
const admin = require('firebase-admin');
admin.initializeApp({projectId:'runthreshold'});
const db = admin.firestore();
const { decrypt } = require('./lib/lib/crypto');
const { ensureFresh, activityHrVelStream } = require('./lib/strava/client');
const U = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';

(async()=>{
  if(!process.env.TOKEN_ENC_KEY){ console.error('FALTA TOKEN_ENC_KEY'); process.exit(1); }
  const snap = await db.doc(`users/${U}/connections/strava`).get();
  let tokens = JSON.parse(decrypt(snap.data().enc));
  tokens = await ensureFresh(tokens);
  console.log('token strava OK');
  const ses = await db.collection(`users/${U}/sessions`).get();
  let bajados=0, yaTenian=0, sinStream=0;
  for(const d of ses.docs){
    const s = d.data();
    if(!s.ejecucion || !s.ejecucion.stravaId) continue;
    const sid = s.ejecucion.stravaId;
    const ex = await db.doc(`users/${U}/streams/${sid}`).get();
    if(ex.exists){ yaTenian++; continue; }
    const st = await activityHrVelStream(tokens.access_token, sid);
    if(!st){ console.log(d.id, '-> Strava sin stream'); sinStream++; continue; }
    await db.doc(`users/${U}/streams/${sid}`).set({
      hr: st.hr, velMs: st.velMs, timeS: st.timeS, n: st.n,
      bajadoPor:'reparacion', at: Date.now(),
    });
    await d.ref.update({ 'ejecucion.tieneStreams': true });
    console.log(d.id, '-> stream bajado ('+st.n+' pts, fcMax='+Math.max(...st.hr)+')');
    bajados++;
  }
  console.log('\n=== RESUMEN ===');
  console.log('bajados:', bajados, '| ya tenian:', yaTenian, '| Strava sin stream:', sinStream);
  process.exit(0);
})().catch(e=>{ console.error('ERROR:', e.message); process.exit(1); });
