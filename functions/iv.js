const admin=require("firebase-admin");
admin.initializeApp({projectId:"trainiqia"});
const db=admin.firestore();
const UID="oEQR5WLYxzY9WAtgaUVbvPTw3zn1";
(async()=>{
  const conn=(await db.doc("users/"+UID+"/connections/intervals").get()).data();
  if(!conn){ console.log("no hay conexion intervals"); process.exit(0); }
  console.log("Campos guardados:", Object.keys(conn).join(", "));
  console.log("athleteId:", conn.athleteId||"(no)");
  process.exit(0);
})();
