const admin=require("firebase-admin");
admin.initializeApp({projectId:"runthreshold"});
const db=admin.firestore();
const {generarBloque}=require("./lib/planner/index.js");
const UID="QSeXR7tOXSRL5NUcg8W607w9EKe2";
(async()=>{
  const cfg=(await db.doc("users/"+UID+"/planConfig/current").get()).data();
  const plan=(await db.doc("users/"+UID+"/plan/current").get()).data();
  // Generar 4 semanas y mirar la tirada larga de cada una
  const bloque=generarBloque({ctlActual:16,ctlPico:29,fcmax:169,config:cfg,numSemanas:4,
    umbralSegPorKm:385,tsb:1,evidenceConfidence:plan.evidenceConfidence,
    volumenMinimoLargoMin: 81});
  bloque.forEach((sem,i)=>{
    const larga=sem.dias.find(d=>d.familia==="largo");
    const etiqueta=["S1 base","S2 +7%","S3 pico","S4 DESCARGA"][i];
    console.log(etiqueta+":", larga? larga.duracionMin+"'" : "(sin larga)");
  });
  process.exit(0);
})();
