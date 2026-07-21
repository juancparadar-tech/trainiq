const admin = require("firebase-admin");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();
const { FieldValue } = require("firebase-admin/firestore");
const UID = process.env.TEST_UID;

(async () => {
  const ref = db.doc("users/" + UID + "/planConfig/current");
  const snapAntes = await ref.get();
  const antes = snapAntes.exists ? snapAntes.data() : null;

  console.log("=== ANTES ===");
  console.log("existe doc:", snapAntes.exists);
  console.log("objetivo:", antes ? JSON.stringify(antes.objetivo, null, 2) : "(sin doc)");

  // Sembrar un objetivo contaminado a proposito para probar el fix,
  // si no hay nada o si quieres forzar el caso.
  if (!antes || !antes.objetivo) {
    console.log("\n(sembrando objetivo contaminado de prueba...)");
    await ref.set({
      objetivo: { tipo: "carrera", distanciaPreset: "21k", fechaCarrera: "2026-10-18",
        metaForma: "subir_volumen", horizonteSemanas: 12, metaVolumenSemanalKm: 30 },
    }, { merge: true });
  }

  // Aplicar la logica nueva de guardarObjetivo (objetivo de CARRERA limpio)
  const ahora = Date.now();
  const prevObj = (await ref.get()).data()?.objetivo || null;
  const objetivo = {
    tipo: "carrera", distanciaPreset: "21k", distanciaKm: null,
    fechaCarrera: "2026-10-18", tiempoMetaSeg: null,
    creadoEn: prevObj?.creadoEn || ahora, actualizadoEn: ahora,
  };
  await ref.set({ objetivo: FieldValue.delete() }, { merge: true }).catch(() => {});
  await ref.set({ objetivo, actualizadoEn: ahora }, { merge: true });

  const despues = (await ref.get()).data().objetivo;
  console.log("\n=== DESPUES ===");
  console.log(JSON.stringify(despues, null, 2));

  const sucio = ("metaForma" in despues) || ("horizonteSemanas" in despues) || ("metaVolumenSemanalKm" in despues);
  console.log("\n" + (sucio
    ? "X TODAVIA CONTAMINADO"
    : "OK LIMPIO — solo campos de carrera"));
  process.exit(0);
})().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
