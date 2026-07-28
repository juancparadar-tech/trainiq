const admin=require("firebase-admin");
admin.initializeApp({projectId:"runthreshold"});
const db=admin.firestore();
const UID="QSeXR7tOXSRL5NUcg8W607w9EKe2";
(async()=>{
  const plan=(await db.doc("users/"+UID+"/plan/current").get()).data();
  const banderas=(plan.incertidumbre?.banderas)||[];
  console.log("Banderas actuales en el plan guardado:", banderas.length);
  banderas.forEach((b,i)=>console.log(`  [${i}] tipo=${b.tipo} direccion=${b.direccion}${b.fuente?` fuente=${b.fuente} fuerza=${b.fuerza}`:''}`));
  // Simular la deteccion de sesgoInfra (misma logica que index.ts)
  const sesgoInfra = banderas.some(b => b.tipo==="intensidad_insuficiente" && b.direccion==="infraestima");
  const sesgoExterno = banderas.some(b => b.tipo==="divergencia_externa" && b.direccion==="infraestima");
  console.log("\nsesgoInfra (interno, por FC):", sesgoInfra);
  console.log("sesgoExterno (voto Intervals):", sesgoExterno);
  console.log("\nNOTA: el plan guardado es ANTERIOR al despliegue del voto.");
  console.log("El voto externo aparecera tras desplegar y recalcular.");
  process.exit(0);
})();
