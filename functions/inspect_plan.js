/**
 * inspect_plan.js — SOLO LECTURA. Ve el estado del plan tras regenerar:
 * que sesiones hay, cuales tienen ejecucion, y si el pasado se conservo.
 */
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();
const UID = process.env.TEST_UID;

function pad(s, n) { s = String(s == null ? "-" : s); return s.length >= n ? s : s + " ".repeat(n - s.length); }

(async () => {
  const hoy = new Date().toISOString().slice(0, 10);
  console.log("================================================================");
  console.log("ESTADO DEL PLAN — hoy=" + hoy);
  console.log("================================================================");

  // plan/current (estado del plan rodante)
  const p = (await db.doc("users/" + UID + "/plan/current").get()).data() || {};
  console.log("");
  console.log("plan/current:");
  console.log("  inicioPlan:      " + p.inicioPlan);
  console.log("  generadoHasta:   " + p.generadoHasta);
  console.log("  generadoEn:      " + (p.generadoEn ? new Date(p.generadoEn).toISOString() : "-"));
  console.log("  proximaSemanaIdx:" + p.proximaSemanaIdx);
  console.log("  ctlActual:       " + p.ctlActual);
  console.log("  objetivo:        " + p.objetivo);

  // Todas las sesiones, ordenadas
  const snap = await db.collection("users/" + UID + "/sessions").get();
  const ses = snap.docs.map((d) => Object.assign({ id: d.id }, d.data())).sort((a, b) => (a.id < b.id ? -1 : 1));

  const pasadas = ses.filter((s) => s.id < hoy);
  const futuras = ses.filter((s) => s.id >= hoy);
  const ejecutadas = ses.filter((s) => s.estado === "ejecutada" || (s.ejecucion && Object.keys(s.ejecucion).length > 0));

  console.log("");
  console.log("SESIONES: total=" + ses.length + "  pasadas=" + pasadas.length + "  futuras(>=hoy)=" + futuras.length + "  con_ejecucion=" + ejecutadas.length);

  console.log("");
  console.log("PASADAS (deberian estar CONGELADAS, no reescritas):");
  console.log("  " + pad("fecha", 12) + pad("estado", 12) + pad("semIdx", 8) + pad("familia", 12) + "generada/regenerada");
  pasadas.slice(-10).forEach((s) => {
    const fam = (s.prescripcion && s.prescripcion.familia) || "-";
    const gen = s.generadaEn ? new Date(s.generadaEn).toISOString().slice(0, 16) : "-";
    const regen = s.regeneradaEn ? new Date(s.regeneradaEn).toISOString().slice(0, 16) : "-";
    console.log("  " + pad(s.id, 12) + pad(s.estado, 12) + pad(s.semanaIdx, 8) + pad(fam, 12) + gen + " / " + regen);
  });

  console.log("");
  console.log("FUTURAS (>= hoy):");
  console.log("  " + pad("fecha", 12) + pad("estado", 12) + pad("semIdx", 8) + pad("familia", 12) + "generadaEn");
  futuras.slice(0, 12).forEach((s) => {
    const fam = (s.prescripcion && s.prescripcion.familia) || "-";
    const gen = s.generadaEn ? new Date(s.generadaEn).toISOString().slice(0, 16) : "-";
    console.log("  " + pad(s.id, 12) + pad(s.estado, 12) + pad(s.semanaIdx, 8) + pad(fam, 12) + gen);
  });

  console.log("");
  console.log("CLAVE: si las PASADAS tienen regeneradaEn reciente o semIdx reiniciado,");
  console.log("el plan pisó el pasado. Si las futuras arrancan en semIdx=0, el plan");
  console.log("empezó de cero en vez de continuar desde donde ibas.");
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
