/**
 * AVISOS AL EQUIPO — lista de espera
 * ---------------------------------------------------------------------------
 * Cuando alguien pide sitio en la beta, avisar por push a los admins. Reutiliza
 * el mismo FCM que ya usa la app para los avisos nocturnos: cero configuración
 * nueva, cero coste.
 *
 * El trigger va sobre la CREACIÓN del documento, no sobre una llamada explícita
 * desde `solicitarAcceso`: así también avisa si una solicitud entra por
 * cualquier otra vía futura, y si el push falla no rompe la solicitud del
 * usuario (que ya está guardada cuando esto corre).
 *
 * Ubicación: functions/src/avisosAdmin.ts
 */

import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { getAuth } from "firebase-admin/auth";
import { db } from "./lib/firestore";

/** Tokens de push de los admins. Un admin puede tener varios dispositivos. */
async function tokensDeAdmins(): Promise<string[]> {
  let emails: string[] = [];
  try {
    emails = (((await db.doc("config/admin").get()).data() as any)?.emails || [])
      .map((e: string) => String(e).trim().toLowerCase());
  } catch (e) {
    return [];
  }
  if (!emails.length) return [];

  const tokens: string[] = [];
  for (const email of emails) {
    try {
      // getUserByEmail evita recorrer toda la tabla de usuarios.
      const u = await getAuth().getUserByEmail(email);
      const snap = await db.doc(`users/${u.uid}/connections/push`).get();
      const t = (snap.data() as any)?.token;
      if (t) tokens.push(t);
    } catch (e) { /* admin sin cuenta o sin push: se salta */ }
  }
  return tokens;
}

export const avisarSolicitud = onDocumentCreated(
  { document: "betaRequests/{uid}", region: "us-central1" },
  async (event) => {
    const s = event.data?.data() as any;
    if (!s) return;

    const tokens = await tokensDeAdmins();
    if (!tokens.length) return;

    const quien = s.nombre || s.email || "Alguien";
    // El motivo en el cuerpo: es lo que decide si invitas o no, y así no hay
    // que abrir la consola para saberlo.
    const cuerpo = s.motivo
      ? `${s.email || ""}\n"${String(s.motivo).slice(0, 160)}"`
      : `${s.email || ""} · sin nota`;

    try {
      await getMessaging().sendEachForMulticast({
        tokens,
        data: {
          titulo: `${quien} pide entrar a la beta`,
          cuerpo,
          tag: "beta-solicitud",
          url: "/admin.html",
        },
        webpush: { headers: { Urgency: "high" }, fcmOptions: { link: "/admin.html" } },
      });
    } catch (e) {
      console.warn("avisarSolicitud: fallo el push", (e as any)?.message);
    }
  },
);

/**
 * Aviso cuando se canjea un enlace de invitación.
 *
 * Es la otra mitad de la historia: sin esto mandas un enlace por WhatsApp y no
 * sabes si la persona entró, salvo que abras la consola a mirar.
 */
export const avisarCanje = onDocumentCreated(
  { document: "betaAccess/{email}", region: "us-central1" },
  async (event) => {
    const a = event.data?.data() as any;
    // Solo los canjes por enlace: las invitaciones manuales las haces tú, ya
    // sabes que existen.
    if (!a || !String(a.invitadoPor || "").startsWith("link:")) return;

    const tokens = await tokensDeAdmins();
    if (!tokens.length) return;

    try {
      await getMessaging().sendEachForMulticast({
        tokens,
        data: {
          titulo: "Alguien entró a la beta",
          cuerpo: `${event.params.email} usó ${a.nota ? "el enlace de " + a.nota : "un enlace de invitación"}`,
          tag: "beta-canje",
          url: "/admin.html",
        },
        webpush: { headers: { Urgency: "high" }, fcmOptions: { link: "/admin.html" } },
      });
    } catch (e) {
      console.warn("avisarCanje: fallo el push", (e as any)?.message);
    }
  },
);
