const admin=require("firebase-admin");
admin.initializeApp({projectId:"runthreshold"});
const db=admin.firestore();
const UID="QSeXR7tOXSRL5NUcg8W607w9EKe2";
(async()=>{
  // Solo confirma que el plan sigue teniendo ETP coherente tras el cambio
  const plan=(await db.doc("users/"+UID+"/plan/current").get()).data();
  console.log("ETP actual en plan:", plan.etpSegPorKm, "s/km");
  console.log("evidenceConfidence:", plan.evidenceConfidence);
  console.log("Banderas:", (plan.incertidumbre?.banderas||[]).map(b=>b.tipo+"/"+b.direccion).join(", "));
  process.exit(0);
})();
