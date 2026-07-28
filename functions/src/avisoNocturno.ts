import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { db } from "./lib/firestore";

const FAM_LABEL: Record<string, string> = {
  facil: "Rodaje fácil",
  largo: "Tirada larga",
  tempo: "Tempo / Umbral",
  intervalos: "Intervalos",
  cuestas: "Cuestas",
  test: "Test de calibración",
  descanso: "Descanso",
};

function mananaISO(zona: string): string {
  const local = new Date(new Date().toLocaleString("en-US", { timeZone: zona }));
  local.setDate(local.getDate() + 1);
  const mm = String(local.getMonth() + 1).padStart(2, "0");
  const dd = String(local.getDate()).padStart(2, "0");
  return `${local.getFullYear()}-${mm}-${dd}`;
}

function redactar(sesion: any): { titulo: string; cuerpo: string } | null {
  const p = sesion?.prescripcion;
  if (!p) return null;
  if (p.familia === "descanso") {
    return {
      titulo: "Mañana toca descansar",
      cuerpo: "Sin entreno programado. El descanso también construye.",
    };
  }
  const nombre = String(p.titulo || FAM_LABEL[p.familia] || "Entreno")
    .replace(/^\s*(TrainIQ|TrainThreshold|Threshold)\s*-\s*/i, "");
  const partes: string[] = [];
  if (p.duracionMin) partes.push(`${p.duracionMin} min`);
  if (p.zona) partes.push(String(p.zona));
  const detalle = p.estructura?.ejecucion || "";
  return {
    titulo: `Mañana: ${nombre}`,
    cuerpo: [partes.join(" · "), detalle].filter(Boolean).join(". ").slice(0, 160),
  };
}

export const avisoNocturno = onSchedule(
  { schedule: "0 20 * * *", timeZone: "America/Bogota", region: "us-central1" },
  async () => {
    const usuarios = await db.collection("users").listDocuments();
    let enviados = 0;
    let limpiados = 0;

    for (const userRef of usuarios) {
      const pushRef = userRef.collection("connections").doc("push");
      const pushSnap = await pushRef.get();
      if (!pushSnap.exists) continue;

      const push = pushSnap.data() as any;
      if (!push?.activo || !push?.token) continue;

      const fecha = mananaISO(push.zona || "America/Bogota");
      const sesSnap = await userRef.collection("sessions").doc(fecha).get();
      if (!sesSnap.exists) continue;

      const texto = redactar(sesSnap.data());
      if (!texto) continue;

      try {
        await admin.messaging().send({
          token: push.token,
          data: { titulo: texto.titulo, cuerpo: texto.cuerpo, tag: "entreno-manana", url: "/" },
          webpush: {
            headers: { Urgency: "normal", TTL: "43200" },
            fcmOptions: { link: "/" },
          },
        });
        enviados++;
      } catch (e: any) {
        const muerto =
          e?.code === "messaging/registration-token-not-registered" ||
          e?.code === "messaging/invalid-registration-token";
        if (muerto) {
          await pushRef.set({ activo: false }, { merge: true });
          limpiados++;
        } else {
          console.error("avisoNocturno: fallo enviando a", userRef.id, e?.message);
        }
      }
    }

    console.log(`avisoNocturno: ${enviados} enviados, ${limpiados} dados de baja`);
  },
);
