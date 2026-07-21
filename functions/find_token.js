/**
 * find_token.js — SOLO LECTURA. Localiza donde vive el token de Strava.
 * Lista subcolecciones de users/UID y busca cualquier doc con campos que
 * huelan a token (access/refresh).
 */
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();
const UID = process.env.TEST_UID;

(async () => {
  console.log("=== Subcolecciones de users/" + UID + " ===");
  const userRef = db.doc("users/" + UID);
  const cols = await userRef.listCollections();
  for (const c of cols) {
    const snap = await c.get();
    console.log("");
    console.log("SUBCOL: " + c.id + "  (" + snap.size + " docs)");
    snap.docs.slice(0, 8).forEach((d) => {
      const keys = Object.keys(d.data());
      const tokenish = keys.filter((k) => /token|access|refresh|strava|expires|scope/i.test(k));
      const marca = tokenish.length ? "  <== TOKEN? [" + tokenish.join(", ") + "]" : "";
      console.log("   doc '" + d.id + "'  keys=[" + keys.join(", ") + "]" + marca);
    });
  }

  // tambien revisamos el doc raiz por si el token esta ahi
  const root = await userRef.get();
  if (root.exists) {
    const keys = Object.keys(root.data());
    const tokenish = keys.filter((k) => /token|access|refresh|strava|expires|scope/i.test(k));
    console.log("");
    console.log("DOC RAIZ users/" + UID + "  keys=[" + keys.join(", ") + "]" +
      (tokenish.length ? "  <== TOKEN? [" + tokenish.join(", ") + "]" : ""));
  }
  console.log("");
  console.log("=== fin ===");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
