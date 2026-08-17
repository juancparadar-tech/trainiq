/**
 * PUERTA DE ADMINISTRACIÓN — punto único de verdad
 * ---------------------------------------------------------------------------
 * Quién es admin: el documento `config/admin` con un array `emails`.
 *   config/admin  →  { emails: ["tu@correo.com"] }
 * Si el documento no existe, NADIE es admin.
 * El email se resuelve desde el token de Auth, nunca desde el cliente: un
 * usuario no puede afirmar ser admin.
 *
 * Antes esta misma función estaba copiada, letra por letra, en seis archivos
 * (adminApi.ts, adminAtleta.ts, motorV3.ts, perfil.ts, perfilEvento.ts,
 * invitaciones.ts). Funcionaban igual hoy, pero un cambio futuro —cachear la
 * lectura, cambiar la ruta del documento, normalizar distinto— solo se habría
 * aplicado donde alguien se acordara de tocar, dejando puertas de admin con
 * criterios distintos silenciosamente. Ahora hay una sola definición.
 *
 * Ubicación: functions/src/lib/adminGate.ts
 */

import { HttpsError } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { db } from "./firestore";

export async function emailDe(uid: string): Promise<string> {
  try {
    return ((await getAuth().getUser(uid)).email || "").trim().toLowerCase();
  } catch (e) {
    return "";
  }
}

/** Lanza `permission-denied` si `uid` no está en `config/admin.emails`. Devuelve el email. */
export async function assertAdmin(uid: string | undefined): Promise<string> {
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");
  const email = await emailDe(uid);
  let admins: string[] = [];
  try {
    admins = (((await db.doc("config/admin").get()).data() as any)?.emails || [])
      .map((e: string) => String(e).trim().toLowerCase());
  } catch (e) { /* sin doc */ }
  if (!email || !admins.includes(email)) {
    throw new HttpsError("permission-denied", "admin/no-autorizado");
  }
  return email;
}
