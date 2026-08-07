/**
 * Aviso nocturno: recuerda el entreno de mañana.
 *
 * Va en functions/src/avisoNocturno.ts
 * Se exporta desde src/index.ts con:
 *     export { avisoNocturno } from "./avisoNocturno";
 *
 * Usa las rutas REALES de este proyecto:
 *   users/{uid}/connections/push      ← token y preferencia del atleta
 *   users/{uid}/sessions/{YYYY-MM-DD} ← la sesión, con el día como id del doc
 *
 * No hay collectionGroup a propósito: recorrer `users` no necesita ningún
 * índice compuesto y con la base actual de atletas cuesta lo mismo.
 */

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

/** Fecha ISO (YYYY-MM-DD) de mañana en la zona horaria del atleta. */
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

/** Lunes de la semana que contiene esa fecha, en ISO. */
function lunesISO(zona: string): string[] {
  const local = new Date(new Date().toLocaleString("en-US", { timeZone: zona }));
  const lunes = new Date(local);
  lunes.setDate(local.getDate() - ((local.getDay() + 6) % 7));
  const dias: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(lunes);
    d.setDate(lunes.getDate() + i);
    dias.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
  }
  return dias;
}

/**
 * Resumen de la semana, los lunes al mediodía.
 *
 * Dos cosas en un solo mensaje: qué le espera —para que la semana empiece con
 * una intención, no con un entreno suelto— y una pregunta abierta sobre cómo
 * fue la anterior. Esa pregunta es la única vía por la que el atleta puede
 * contarle al motor algo que Strava no mide.
 */
export const resumenSemanal = onSchedule(
  { schedule: "0 12 * * 1", timeZone: "America/Bogota", region: "us-central1" },
  async () => {
    const usuarios = await db.collection("users").listDocuments();
    let enviados = 0;

    for (const userRef of usuarios) {
      const pushRef = userRef.collection("connections").doc("push");
      const pushSnap = await pushRef.get();
      if (!pushSnap.exists) continue;
      const push = pushSnap.data() as any;
      if (!push?.activo || !push?.token) continue;

      const dias = lunesISO(push.zona || "America/Bogota");
      const ses = await Promise.all(
        dias.map((f) => userRef.collection("sessions").doc(f).get()));

      const activas = ses
        .map((d) => (d.exists ? (d.data() as any) : null))
        .filter((s: any) => s && s.prescripcion && s.prescripcion.familia !== "descanso");

      // Sin plan esta semana no hay nada que resumir.
      if (!activas.length) continue;

      const min = activas.reduce((a: number, s: any) => a + (s.prescripcion.duracionMin || 0), 0);
      const tipos = activas
        .map((s: any) => FAM_LABEL[s.prescripcion.familia] || s.prescripcion.familia)
        .filter((v: string, i: number, arr: string[]) => arr.indexOf(v) === i);

      const horas = Math.round((min / 60) * 10) / 10;
      const titulo = `Tu semana: ${activas.length} entrenos · ${horas} h`;
      const cuerpo = `${tipos.join(" · ")}. ¿Cómo te fue la semana pasada?`;

      try {
        await admin.messaging().send({
          token: push.token,
          data: { titulo, cuerpo, tag: "resumen-semanal", url: "/?semana=1" },
          webpush: { headers: { Urgency: "normal", TTL: "86400" }, fcmOptions: { link: "/?semana=1" } },
        });
        enviados++;
      } catch (e: any) {
        const muerto = e?.code === "messaging/registration-token-not-registered"
          || e?.code === "messaging/invalid-registration-token";
        if (muerto) await pushRef.set({ activo: false }, { merge: true });
        else console.error("resumenSemanal: fallo con", userRef.id, e?.message);
      }
    }

    console.log(`resumenSemanal: ${enviados} enviados`);
  },
);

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

      // Sin sesión no mandamos nada: una notificación vacía cada noche es la
      // forma más rápida de que el atleta desactive todas.
      if (!sesSnap.exists) continue;

      const texto = redactar(sesSnap.data());
      if (!texto) continue;

      try {
        await admin.messaging().send({
          token: push.token,
          // Solo `data`: así el service worker decide cómo mostrarla y no
          // salen dos notificaciones (una del sistema y otra nuestra).
          data: { titulo: texto.titulo, cuerpo: texto.cuerpo, tag: "entreno-manana", url: "/" },
          webpush: {
            headers: { Urgency: "normal", TTL: "43200" },
            fcmOptions: { link: "/" },
          },
        });
        enviados++;
      } catch (e: any) {
        // Token muerto (app desinstalada, permiso revocado): lo damos de baja
        // para no reintentarlo cada noche.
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
