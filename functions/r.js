const admin=require("firebase-admin");
admin.initializeApp({projectId:"trainiqia"});
const db=admin.firestore();
const UID="oEQR5WLYxzY9WAtgaUVbvPTw3zn1";
(async()=>{
  const st=(await db.doc("users/"+UID+"/state/current").get()).data();
  if(!st){ console.log("no hay state/current"); process.exit(0); }
  console.log("CTL:", st.ctl);
  console.log("ATL:", st.atl);
  console.log("TSB:", st.tsb);
  console.log("readiness:", st.readiness);
  console.log("fatigueState:", st.fatigueState);
  console.log("capacityMod:", st.trainingCapacityModifier);
  process.exit(0);
})();
