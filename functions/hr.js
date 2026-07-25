const admin=require("firebase-admin");
admin.initializeApp({projectId:"trainiqia"});
const db=admin.firestore();
const {generarSemana}=require("./lib/planner/index.js");
const UID="oEQR5WLYxzY9WAtgaUVbvPTw3zn1";
(async()=>{
  const cfg=(await db.doc("users/"+UID+"/planConfig/current").get()).data();
  const plan=(await db.doc("users/"+UID+"/plan/current").get()).data();
  const banderas=(plan.incertidumbre?.banderas)||[];
  const sesgo=banderas.some(b=>b.tipo==="intensidad_insuficiente"&&b.direccion==="infraestima");
  const sem=generarSemana({ctlActual:16,ctlPico:29,fcmax:169,config:cfg,semanaIdx:1,
    umbralSegPorKm:370,tsb:1,evidenceConfidence:plan.evidenceConfidence,sesgoInfraestimacion:sesgo});
  const t=sem.dias.find(d=>d.familia==="tempo");
  console.log("Sesgo:", sesgo, "| Confianza:", plan.evidenceConfidence);
  console.log("Bloques del tempo (lo que va al reloj):");
  (t.bloques||[]).forEach(b=>{
    (b.pasos||[]).forEach(p=>{
      const ctrl = p.controlador==="hr" ? ("HR "+p.zonaHR) : "PACE";
      console.log("  ["+p.tipo+"] "+p.durMin+"min -> "+ctrl);
    });
  });
  process.exit(0);
})();
