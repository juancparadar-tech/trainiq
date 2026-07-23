const admin=require("firebase-admin");
admin.initializeApp({projectId:"trainiqia"});
const db=admin.firestore();
const UID="oEQR5WLYxzY9WAtgaUVbvPTw3zn1";
(async()=>{
  const cols=await db.collection("users/"+UID).listCollections();
  console.log("Subcolecciones:", cols.map(c=>c.id).join(", "));
  process.exit(0);
})();
