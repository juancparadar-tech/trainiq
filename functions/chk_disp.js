const admin=require("firebase-admin");
admin.initializeApp({projectId:"runthreshold"});
const db=admin.firestore();
(async()=>{
  const uid="QSeXR7tOXSRL5NUcg8W607w9EKe2";
  const pc=await db.doc("users/"+uid+"/planConfig/current").get();
  const d=pc.data();
  console.log("disponibilidad:", JSON.stringify(d.disponibilidad, null, 2));
  console.log("\nobjetivo completo:", JSON.stringify(d.objetivo, null, 2));
  process.exit(0);
})();
