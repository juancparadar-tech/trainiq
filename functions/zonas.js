const admin=require("firebase-admin");
admin.initializeApp({projectId:"trainiqia"});
const db=admin.firestore();
const UID="VbCEZE4luMOKjkvQTMdZo5cgC0K3";
(async()=>{
  const ses=await db.collection("users/"+UID+"/sessions").limit(30).get();
  ses.forEach(d=>{
    const p=d.data().prescripcion;
    if(p && (p.familia==="tempo"||p.familia==="intervalos")){
      console.log(d.id, p.familia, "|", (p.estructura?.ejecucion||"").slice(0,90));
    }
  });
  process.exit(0);
})();
