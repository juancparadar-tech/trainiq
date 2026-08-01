/**
 * INVITACIONES POR ENLACE
 * ---------------------------------------------------------------------------
 * Invitar por correo exige saber de antemano con qué cuenta de Google entrará
 * la persona — y casi nadie lo sabe de memoria. Un enlace resuelve eso: se
 * manda por WhatsApp, la persona entra con la cuenta que quiera y se invita
 * sola al canjear.
 *
 *   betaInvites/{token}  →  { creadoPor, nota, usos, usosMax, caduca, canjes[] }
 *
 * El token es corto (6 caracteres) porque va en un enlace que se lee en voz
 * alta y se teclea a mano; la seguridad no está en su longitud sino en los
 * límites: usos máximos y caducidad. Un enlace filtrado abre, como mucho,
 * los sitios que le quedaban y solo hasta su fecha.
 *
 * Ubicación: functions/src/invitaciones.ts
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { db } from "./lib/firestore";

const DIA = 86400000;

/** Sin vocales: no se forman palabras por accidente, ni malsonantes ni confusas. */
const ALFABETO = "23456789bcdfghjkmnpqrstvwxz";

function nuevoToken(largo = 6): string {
  let t = "";
  for (let i = 0; i < largo; i++) {
    t += ALFABETO[Math.floor(Math.random() * ALFABETO.length)];
  }
  return t;
}

async function esAdmin(uid: string | undefined): Promise<string> {
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");
  const email = ((await getAuth().getUser(uid)).email || "").trim().toLowerCase();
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

/** Crear un enlace. usosMax 1 = invitación personal; 10 = un grupo de running. */
export const adminCrearInvitacion = onCall(async (req) => {
  const admin = await esAdmin(req.auth?.uid);

  const usosMax = Math.max(1, Math.min(100, Number(req.data?.usosMax) || 1));
  const dias = Math.max(1, Math.min(365, Number(req.data?.dias) || 30));
  const nota = String(req.data?.nota || "").slice(0, 120);

  // Reintentar si el token ya existe: con 27^6 combinaciones es improbable,
  // pero una colisión silenciosa robaría los usos de otra invitación.
  let token = "";
  for (let i = 0; i < 5; i++) {
    const t = nuevoToken();
    if (!(await db.doc(`betaInvites/${t}`).get()).exists) { token = t; break; }
  }
  if (!token) throw new HttpsError("internal", "No se pudo generar el token");

  const doc = {
    token,
    creadoPor: admin,
    nota: nota || null,
    usos: 0,
    usosMax,
    caduca: Date.now() + dias * DIA,
    canjes: [] as string[],
    at: Date.now(),
  };
  await db.doc(`betaInvites/${token}`).set(doc);
  return doc;
});

/** Retirar un enlace de circulación. */
export const adminBorrarInvitacion = onCall(async (req) => {
  await esAdmin(req.auth?.uid);
  const token = String(req.data?.token || "").trim().toLowerCase();
  if (!token) throw new HttpsError("invalid-argument", "Falta token");
  await db.doc(`betaInvites/${token}`).delete();
  return { ok: true };
});

/**
 * Canjear. Lo llama la APP (no la consola) justo después del login, cuando la
 * URL trae ?i=token.
 *
 * La transacción es lo que hace fiable el contador: sin ella, dos personas
 * abriendo el mismo enlace a la vez podrían pasar por un único sitio libre.
 */
export const canjearInvitacion = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");

  const token = String(req.data?.token || "").trim().toLowerCase();
  if (!token) return { ok: false, motivo: "sin-token" };

  const email = ((await getAuth().getUser(uid)).email || "").trim().toLowerCase();
  if (!email) return { ok: false, motivo: "sin-email" };

  // Si ya está invitado, el enlace no se gasta.
  if ((await db.doc(`betaAccess/${email}`).get()).exists) {
    return { ok: true, yaTenia: true };
  }

  const ref = db.doc(`betaInvites/${token}`);
  const resultado = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { ok: false, motivo: "no-existe" };
    const inv = snap.data() as any;

    if (inv.caduca && inv.caduca < Date.now()) return { ok: false, motivo: "caducada" };
    if ((inv.usos || 0) >= (inv.usosMax || 1)) return { ok: false, motivo: "agotada" };

    tx.update(ref, {
      usos: (inv.usos || 0) + 1,
      canjes: [...(inv.canjes || []), email],
      ultimoCanje: Date.now(),
    });
    tx.set(db.doc(`betaAccess/${email}`), {
      email,
      invitadoPor: "link:" + token,
      nota: inv.nota || null,
      at: Date.now(),
    }, { merge: true });
    return { ok: true };
  });

  return resultado;
});
