/**
 * Threshold — Estado de conexiones del usuario.
 * ------------------------------------------------------------------
 * Función liviana que le dice al frontend qué integraciones tiene conectadas
 * el usuario (Strava, Intervals.icu), para mostrar el estado correcto en la
 * pantalla de Conexiones sin exponer ni descifrar credenciales.
 *
 * Solo comprueba EXISTENCIA de los documentos de conexión. No lee tokens,
 * no llama a APIs externas, no descifra nada.
 */
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { db } from "./lib/firestore";

export const estadoConexiones = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");

  const [stravaSnap, intervalsSnap] = await Promise.all([
    db.doc(`users/${uid}/connections/strava`).get(),
    db.doc(`users/${uid}/connections/intervals`).get(),
  ]);

  return {
    strava: stravaSnap.exists,
    intervals: intervalsSnap.exists,
  };
});