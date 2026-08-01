const admin=require("firebase-admin");
admin.initializeApp({projectId:"runthreshold"});
const db=admin.firestore();
const UID="QSeXR7tOXSRL5NUcg8W607w9EKe2";
(async()=>{
  const plan=(await db.doc("users/"+UID+"/plan/current").get()).data();
  console.log("ETP:", plan.etpSegPorKm, "| PQ:", plan.evidenceConfidence);
  const today=(await db.doc("users/"+UID+"/state/"+new Date().toISOString().slice(0,10)).get()).data();
  console.log("Estado hoy:", today ? `CTL ${today.ctl} ATL ${today.atl} TSB ${today.tsb}` : "sin state hoy");
  console.log("Banderas:", (plan.incertidumbre?.banderas||[]).map(b=>b.tipo+"/"+b.direccion+(b.fuente?"("+b.fuente+" f="+b.fuerza+")":"")).join(" | "));
  const ses=await db.collection("users/"+UID+"/sessions").get();
  console.log("\nSesiones (familia):");
  const fams={};
  ses.forEach(d=>{ const s=d.data(); fams[s.familia]=(fams[s.familia]||0)+1; });
  console.log(" ", JSON.stringify(fams));
  const tests=[]; ses.forEach(d=>{ if(d.data().familia==="test") tests.push(d.id); });
  console.log("Tests agendados:", tests.length ? tests.join(", ") : "NINGUNO");
  process.exit(0);
})();
