const admin=require("firebase-admin");
admin.initializeApp({projectId:"runthreshold"});
const db=admin.firestore();
(async()=>{
  const users=await db.collection("users").listDocuments();
  console.log("Usuarios en runthreshold:", users.length);
  for(const u of users){
    console.log("\nUID:", u.id);
    const pc=await db.doc("users/"+u.id+"/planConfig/current").get();
    if(pc.exists){
      const d=pc.data();
      console.log("  planConfig existe. Campos:", Object.keys(d).join(", "));
      console.log("  objetivo:", JSON.stringify(d.objetivo));
      console.log("  dias:", JSON.stringify(d.dias||d.diasEntreno));
      console.log("  minPorSesion:", d.minPorSesion);
    } else {
      console.log("  planConfig NO existe");
    }
    const conns=await u.collection("connections").listDocuments();
    console.log("  connections:", conns.map(c=>c.id).join(", ")||"ninguna");
  }
  process.exit(0);
})();
