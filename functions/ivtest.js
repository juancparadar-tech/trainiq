const admin=require("firebase-admin");
admin.initializeApp({projectId:"runthreshold"});
const db=admin.firestore();
const {decrypt}=require("./lib/lib/crypto.js");
const UID="QSeXR7tOXSRL5NUcg8W607w9EKe2";
(async()=>{
  const snap=await db.doc("users/"+UID+"/connections/intervals").get();
  if(!snap.exists){ console.log("no hay conexion intervals"); process.exit(0); }
  const {apiKey, athleteId}=JSON.parse(decrypt(snap.data().enc));
  console.log("athleteId:", athleteId);
  const auth="Basic "+Buffer.from("API_KEY:"+apiKey).toString("base64");
  const url="https://intervals.icu/api/v1/athlete/"+athleteId;
  const r=await fetch(url,{headers:{Authorization:auth}});
  console.log("HTTP", r.status);
  const d=await r.json();
  // Buscar campos relacionados con umbral de carrera
  console.log("\n--- Campos de nivel superior ---");
  console.log(Object.keys(d).join(", "));
  if(d.sportSettings){
    console.log("\n--- sportSettings ---");
    (Array.isArray(d.sportSettings)?d.sportSettings:[d.sportSettings]).forEach((ss,i)=>{
      console.log(`[${i}] types:`, JSON.stringify(ss.types||ss.type||"?"));
      const campos={};
      for(const k of Object.keys(ss)){
        if(/threshold|pace|lthr|hr|ftp|zone/i.test(k)) campos[k]=ss[k];
      }
      console.log("    campos umbral:", JSON.stringify(campos));
    });
  }
  process.exit(0);
})();
