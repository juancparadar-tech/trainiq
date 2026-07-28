const { votoDivergenciaExterna, divergenciaCriticaSegKm, PESO_FUENTE_EXTERNA } = require("./lib/incertidumbre.js");
const { umbralCarreraIntervals } = require("./lib/intervalsPmc.js");
const admin=require("firebase-admin");
admin.initializeApp({projectId:"runthreshold"});
const db=admin.firestore();
const {decrypt}=require("./lib/lib/crypto.js");
const UID="QSeXR7tOXSRL5NUcg8W607w9EKe2";
const fmt=(s)=>Math.floor(s/60)+":"+String(Math.round(s%60)).padStart(2,"0");

(async()=>{
  const snap=await db.doc("users/"+UID+"/connections/intervals").get();
  const iCred=JSON.parse(decrypt(snap.data().enc));
  const intervalsSegKm = await umbralCarreraIntervals(iCred);
  console.log("Intervals threshold_pace:", intervalsSegKm, "s/km =", fmt(intervalsSegKm));

  const plan=(await db.doc("users/"+UID+"/plan/current").get()).data();
  const etpSegKm = plan.etpSegPorKm;
  const pq = plan.evidenceConfidence;
  console.log("ETP del motor:", etpSegKm, "s/km =", fmt(etpSegKm), "| PQ:", pq);

  console.log("\nDivergencia critica (V1):", divergenciaCriticaSegKm(pq), "s/km");
  console.log("Peso Intervals:", PESO_FUENTE_EXTERNA.intervals_threshold);
  const voto = votoDivergenciaExterna(etpSegKm, intervalsSegKm, "intervals_threshold", pq);
  console.log("\n--- VOTO ---");
  if(voto){
    console.log("direccion:", voto.direccion);
    console.log("fuerza:", voto.fuerza);
    console.log("deltaSegKm:", voto.deltaSegKm);
    console.log("mensaje:", voto.mensaje);
  } else {
    console.log("NO se emitio voto");
  }
  process.exit(0);
})();
