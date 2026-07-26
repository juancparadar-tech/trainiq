const admin=require("firebase-admin");
admin.initializeApp({projectId:"trainiqia"});
const db=admin.firestore();
(async()=>{
  const users=await db.collection("users").listDocuments();
  console.log("Total usuarios:", users.length);
  for(const u of users){
    const cols=await u.listCollections();
    const planConfig=await db.doc("users/"+u.id+"/planConfig/current").get();
    const tieneObjetivo = planConfig.exists && planConfig.data().objetivo;
    console.log("  "+u.id.slice(0,8)+"... | subcols: "+cols.map(c=>c.id).join(",")+" | objetivo: "+(tieneObjetivo?"SI":"no"));
  }
  process.exit(0);
})();
