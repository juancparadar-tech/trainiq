// Diagnóstico: qué EJE y qué PLANTILLA está ganando la tirada larga cada
// semana, para saber si el problema es la plantilla (ya se penaliza el
// clamp) o el eje (resistFatiga, con templates de rango angosto, ganando
// la semana antes de que elegirSesion() siquiera compita entre plantillas).
//
// Correr desde ~/trainiq/functions (con las credenciales de Cloud Shell):
//   node diagFondo.js [uid opcional]
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "runthreshold" });
const db = admin.firestore();

(async () => {
  const uidArg = process.argv[2];
  const uids = [];
  if (uidArg) {
    uids.push(uidArg);
  } else {
    const users = await db.collection("users").listDocuments();
    for (const u of users) {
      const conn = await u.collection("connections").doc("strava").get();
      if (conn.exists) uids.push(u.id);
    }
  }

  for (const uid of uids) {
    const hoy = new Date().toISOString().slice(0, 10);
    const snap = await db.collection(`users/${uid}/sessions`)
      .where("fecha", ">=", hoy).orderBy("fecha").get();
    if (snap.empty) continue;

    console.log(`\n=== ${uid} ===`);
    snap.forEach((d) => {
      const s = d.data();
      // Solo las sesiones de fondo/tirada larga: eje durabilidad o
      // resistFatiga, o familia "largo"/"carrera".
      const eje = s.eje;
      const fam = s.prescripcion?.familia;
      if (eje !== "durabilidad" && eje !== "resistFatiga" && eje !== "base") return;
      if (fam && !["largo", "carrera", "facil"].includes(fam)) return;
      // Filtra domingos con duración >= 60' -- la tirada larga real, no un
      // rodaje corto que también cayó en eje "base"/"durabilidad".
      const durMin = s.prescripcion?.duracionMin || 0;
      if (durMin < 60) return;
      console.log(
        `${s.fecha}  eje=${eje}  familia=${fam}  plantilla=${s.prescripcion?.titulo || s.prescripcion?.nombre}  ` +
        `dur=${durMin}'  esDescarga=${!!s.esDescarga}  semanaPlan=${s.semanaPlan}`,
      );
    });
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
