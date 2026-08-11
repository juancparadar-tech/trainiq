/**
 * Helper de notificaciones push. Centraliza el envío a un atleta reutilizando
 * la infraestructura que ya existe (connections/push con token + zona).
 *
 * Lo usan los avisos de cambios del motor: ETP recalibrado, zonas de FC
 * ajustadas, actividad procesada. El principio rector #1 en acción: el motor
 * decide y la app EXPLICA lo que cambió.
 *
 * NUNCA lanza: un fallo de push jamás debe romper el cálculo que lo disparó.
 * Si el token está muerto, lo marca inactivo para no reintentar en vano.
 */
import * as admin from "firebase-admin";

const db = admin.firestore();

export async function enviarPushAAtleta(
  uid: string,
  titulo: string,
  cuerpo: string,
  tag: string,
  url = "/",
): Promise<boolean> {
  try {
    const snap = await db.doc(`users/${uid}/connections/push`).get();
    const push = snap.data() as any;
    if (!push?.activo || !push?.token) return false;
    const prefs = push.preferencias || {};
    if (prefs[tag] === false) return false;
    await admin.messaging().send({
      token: push.token,
      data: { titulo, cuerpo, tag, url },
      webpush: {
        headers: { Urgency: "normal", TTL: "43200" },
        fcmOptions: { link: url },
      },
    });
    return true;
  } catch (e: any) {
    const muerto =
      e?.code === "messaging/registration-token-not-registered" ||
      e?.code === "messaging/invalid-registration-token";
    if (muerto) {
      try {
        await db.doc(`users/${uid}/connections/push`).set(
          { activo: false, motivoBaja: "token-invalido" }, { merge: true },
        );
      } catch (_) { /* nada que hacer */ }
    }
    return false;
  }
}
