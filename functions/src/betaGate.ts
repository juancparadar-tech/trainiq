/**
 * PUERTA DE LA BETA
 * ---------------------------------------------------------------------------
 * Threshold entra en beta cerrada: cualquiera puede autenticarse con Google
 * (eso lo controla Firebase Auth, no nosotros), pero solo los correos de la
 * lista pueden usar la app. Todo lo que cuesta dinero — cálculo de estado,
 * generación de plan, llamadas al coach, OAuth de Strava — pasa por aquí.
 *
 * Estructura en Firestore:
 *
 *   betaAccess/{email}     → { nota, invitadoPor, at }   la lista blanca
 *   betaRequests/{uid}     → { email, nombre, motivo, at, estado }
 *
 * El email es la clave del documento, en minúsculas: así la comprobación es
 * una lectura directa por id (barata, sin índices) y las reglas de Firestore
 * pueden hacer el mismo exists() sin duplicar lógica.
 *
 * Para invitar a alguien: crea el documento betaAccess/su@correo.com desde la
 * consola de Firestore. Para revocar: bórralo. No hace falta redeploy.
 *
 * Ubicación: functions/src/betaGate.ts
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { db } from "./lib/firestore";

/** Modo de la beta. En "abierta" la puerta no bloquea a nadie. */
type ModoBeta = "cerrada" | "abierta";

async function modoBeta(): Promise<ModoBeta> {
  try {
    const snap = await db.doc("config/beta").get();
    return ((snap.data() as any)?.modo === "abierta") ? "abierta" : "cerrada";
  } catch (e) {
    return "cerrada";   // ante la duda, cerrada
  }
}

function normalizar(email: string | undefined | null): string {
  return (email || "").trim().toLowerCase();
}

/** ¿Está este correo en la lista? */
export async function tieneAcceso(email: string): Promise<boolean> {
  const e = normalizar(email);
  if (!e) return false;
  if (await modoBeta() === "abierta") return true;
  try {
    const snap = await db.doc(`betaAccess/${e}`).get();
    return snap.exists;
  } catch (err) {
    return false;
  }
}

/**
 * Puerta para las Cloud Functions. Lanza `permission-denied` si el usuario no
 * está invitado, con un código que el front distingue del resto de errores.
 *
 * Se resuelve el email desde el token de Auth (no desde el cliente): un
 * usuario no puede afirmar ser otro.
 */
export async function assertBeta(uid: string): Promise<void> {
  let email = "";
  try {
    email = normalizar((await getAuth().getUser(uid)).email);
  } catch (e) {
    throw new HttpsError("permission-denied", "beta/sin-email");
  }
  if (!(await tieneAcceso(email))) {
    throw new HttpsError("permission-denied", "beta/no-invitado");
  }
}

/** Versión para endpoints HTTP (stravaCallback): devuelve bool, no lanza. */
export async function puedePasar(uid: string): Promise<boolean> {
  try {
    const email = normalizar((await getAuth().getUser(uid)).email);
    return await tieneAcceso(email);
  } catch (e) {
    return false;
  }
}

/**
 * El front pregunta esto justo después del login, antes de pintar la app.
 * Nunca lanza: responder "no invitado" es una respuesta válida, no un error.
 */
export const estadoBeta = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");

  let email = "";
  try { email = normalizar((await getAuth().getUser(uid)).email); } catch (e) { /* sin email */ }

  const permitido = await tieneAcceso(email);
  let solicitado = false;
  if (!permitido) {
    try { solicitado = (await db.doc(`betaRequests/${uid}`).get()).exists; } catch (e) { /* nada */ }
  }
  return { permitido, solicitado, email };
});

/**
 * Pedir sitio en la beta. Idempotente: pulsar dos veces no crea dos
 * solicitudes ni reinicia la fecha original.
 */
export const solicitarAcceso = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");

  const usuario = await getAuth().getUser(uid).catch(() => null);
  const email = normalizar(usuario?.email);
  if (await tieneAcceso(email)) return { ok: true, yaTienesAcceso: true };

  const ref = db.doc(`betaRequests/${uid}`);
  const ya = await ref.get();
  if (ya.exists) return { ok: true, solicitado: true };

  const motivo = String(req.data?.motivo || "").slice(0, 500);
  await ref.set({
    uid, email,
    nombre: usuario?.displayName || null,
    motivo: motivo || null,
    estado: "pendiente",
    at: Date.now(),
  });
  return { ok: true, solicitado: true };
});
