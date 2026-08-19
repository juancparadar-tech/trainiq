/**
 * Threshold — Instancia única de Firestore
 * ============================================================================
 * IMPORTANTE: `ignoreUndefinedProperties`.
 *
 * Por defecto, Firestore RECHAZA cualquier `undefined` y aborta la escritura
 * completa con un error críptico:
 *
 *   "Cannot use undefined as a Firestore value (found in field X)"
 *
 * Eso tumbó la generación de planes cuando el planner no producía `bloques`
 * para los días de descanso. Un solo campo opcional sin valor rompía todo.
 *
 * Con esta opción, los campos `undefined` simplemente se omiten del documento.
 * Seguimos normalizando los valores en el motor (undefined -> null explícito
 * donde el campo importa), pero esto es el cinturón de seguridad: un campo
 * opcional olvidado no debe tumbar una Cloud Function entera.
 *
 * OJO: `settings()` debe llamarse ANTES de cualquier operación de lectura o
 * escritura, y solo una vez. Por eso vive aquí, en el módulo que crea la
 * instancia, y no en index.ts.
 */
import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

if (getApps().length === 0) initializeApp();

export const db = getFirestore();

// Debe ejecutarse antes de la primera operación. Si el módulo se importa dos
// veces, settings() lanzaría; lo protegemos.
try {
  db.settings({ ignoreUndefinedProperties: true });
} catch {
  // Ya estaba configurado: no pasa nada.
}