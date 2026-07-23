const admin=require("firebase-admin");
admin.initializeApp({projectId:"trainiqia"});
const db=admin.firestore();
const UIDS={Juan:"oEQR5WLYxzY9WAtgaUVbvPTw3zn1", Angie:"VbCEZE4luMOKjkvQTMdZo5cgC0K3"};
(async()=>{
  for(const [n,uid] of Object.entries(UIDS)){
    const st=(await db.doc("users/"+uid+"/plan/current").get()).data();
    if(!st){ console.log(n+": sin plan"); continue; }
    console.log("--- "+n+" ---");
    console.log("  ETP:", st.etpSegPorKm || st.umbralSegPorKm);
    console.log("  confianza:", st.evidenceConfidence);
    console.log("  razon:", (st.etpRazon||"").slice(0,150));
  }
  process.exit(0);
})();
