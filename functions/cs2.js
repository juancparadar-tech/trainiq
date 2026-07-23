const admin=require("firebase-admin");
admin.initializeApp({projectId:"trainiqia"});
const db=admin.firestore();
const UIDS={Juan:"oEQR5WLYxzY9WAtgaUVbvPTw3zn1", Angie:"VbCEZE4luMOKjkvQTMdZo5cgC0K3"};
(async()=>{
  for(const [n,uid] of Object.entries(UIDS)){
    const st=(await db.doc("users/"+uid+"/plan/current").get()).data();
    console.log("--- "+n+" ---");
    console.log("  razon completa:", st.etpRazon||"(sin razon)");
    if(st.incertidumbre) console.log("  incertidumbre:", JSON.stringify(st.incertidumbre).slice(0,400));
    console.log("");
  }
  process.exit(0);
})();
