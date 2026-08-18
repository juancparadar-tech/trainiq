/**
 * Threshold — Evidence Ledger
 * ============================================================================
 * QUÉ ES
 * ----------------------------------------------------------------------------
 * Un registro inmutable de CADA cambio del ETP, con su causa y su evidencia.
 *
 *   «Cada vez que el ETP cambie, el motor debe poder explicar exactamente por
 *    qué.»  — el fisiólogo
 *
 * Ventajas que él señaló:
 *   - El atleta entiende por qué cambió su umbral.
 *   - Puedes depurar el motor rápidamente cuando algo no cuadra.
 *   - Facilita validar el algoritmo frente a entrenadores y fisiólogos.
 *   - Hace Threshold completamente auditable — algo muy poco común en apps de
 *     entrenamiento.
 *
 * ----------------------------------------------------------------------------
 * QUÉ NO ES
 * ----------------------------------------------------------------------------
 * NO es `umbralHistory` (snapshots diarios del estado). El ledger registra
 * EVENTOS: momentos en que el ETP cambió, o en que el motor decidió NO cambiarlo
 * teniendo evidencia. Un día sin cambios no genera entrada.
 *
 * Tampoco es el ledger de CONTRIBUCIONES que el fisiólogo describió:
 *
 *     ETP 5:35 → 5:33
 *     + Carrera 10K (+0.42)
 *     + Tempo continuo (+0.21)
 *     − Evidencia antigua (−0.08)
 *
 * Eso requiere fusión multi-fuente, que aún no existe (hoy la única fuente es
 * Critical Speed). Cuando existan carrera, tempo y deriva como fuentes
 * independientes, cada entrada llevará su desglose de contribuciones. La
 * estructura ya está preparada: ver `contribuciones`.
 */

import { db } from "./lib/firestore";
import { isoDay, diasEntre, DIAS_MEMORIA } from "./sesiones";

// ============================================================================
// TIPOS
// ============================================================================

export type CausaCambio =
  | "recalibracion_semanal"   // el ETP se recalcula cada 7 días
  | "tempo"                   // clase C: ajuste limitado
  | "carrera"                 // clase A: actualización libre
  | "test"                    // clase B: actualización libre
  | "evidence_conflict"       // hubo evidencia, pero contradecía: NO se aplicó
  | "cambio_ventana"          // la ventana ganadora cambió (90 <-> 120)
  | "sin_evidencia";          // el ETP pasó a null

/**
 * Contribución de una fuente al valor final.
 * Preparado para la fusión multi-fuente. Hoy siempre hay una sola.
 */
export interface Contribucion {
  fuente: string;             // "Critical Speed", "Carrera 10K", "Tempo continuo"
  /** Cuánto empujó el ETP, en s/km. Negativo = más rápido. */
  deltaSegKm: number;
  /** Peso de esta fuente en la decisión (0-1). */
  peso: number;
}

export interface EntradaLedger {
  /** YYYY-MM-DD. Es también el id del documento (con sufijo si hay varios ese día). */
  fecha: string;

  etpAnterior: number | null;
  etpNuevo: number | null;
  /** Cambio en s/km. Positivo = más lento. 0 = el motor decidió no mover. */
  cambioSegKm: number;

  causa: CausaCambio;
  /** Explicación honesta, para el atleta. */
  explicacion: string;

  // Evidencia que sostuvo (o no) el cambio
  claseEvidencia: string | null;      // A/B/C/D
  nombreClase: string | null;         // "Competitive Evidence"...
  evidenceScore: number | null;       // 0-100
  /** ¿El cambio se limitó? (clase C, o conflicto) */
  limitado: boolean;

  // Confianza antes y después
  confianzaAnterior: number | null;
  confianzaNueva: number | null;

  /** De qué actividad salió, si aplica. */
  stravaId: string | null;
  fechaActividad: string | null;

  /** Desglose por fuente. Hoy siempre una; preparado para la fusión. */
  contribuciones: Contribucion[];

  registradoEn: number;               // epoch ms
}

// ============================================================================
// ESCRITURA
// ============================================================================

/**
 * Registra un cambio del ETP.
 *
 * IMPORTANTE: solo se llama cuando algo PASÓ. Un día en que el motor revisa y
 * no cambia nada no genera entrada — el ledger contaría ruido, no historia.
 *
 * La excepción: `evidence_conflict`. Ahí el ETP no cambia, pero el hecho de que
 * el motor haya visto evidencia y decidido no aplicarla SÍ es información
 * valiosa. Es justo lo que un entrenador anotaría.
 */
export async function registrar(
  uid: string,
  entrada: Omit<EntradaLedger, "registradoEn">,
): Promise<void> {
  // Puede haber varios eventos el mismo día (p.ej. un tempo y una recalibración).
  // El id lleva un sufijo con la hora para no sobrescribir.
  const ahora = Date.now();
  const hhmm = new Date(ahora).toISOString().slice(11, 16).replace(":", "");
  const id = `${entrada.fecha}_${hhmm}_${entrada.causa}`;

  await db.doc(`users/${uid}/etpLedger/${id}`).set({
    ...entrada,
    registradoEn: ahora,
  });
}

// ============================================================================
// CONSTRUCTORES — uno por tipo de evento
// ============================================================================

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

/** El ETP se recalculó en la revisión semanal. */
export function porRecalibracion(
  fecha: string, etpAnterior: number | null, etpNuevo: number,
  confAnterior: number | null, confNueva: number,
  ventanaDias: number, nActividades: number,
): Omit<EntradaLedger, "registradoEn"> {
  const delta = etpAnterior !== null ? etpNuevo - etpAnterior : 0;
  return {
    fecha, etpAnterior, etpNuevo, cambioSegKm: Math.round(delta),
    causa: "recalibracion_semanal",
    explicacion: etpAnterior === null
      ? `Primera estimación de tu ritmo umbral: ${fmt(etpNuevo)}/km.`
      : delta === 0
        ? "La recalibración semanal confirma tu ritmo umbral."
        : `Recalibración semanal: tu ritmo umbral pasa de ${fmt(etpAnterior)} a ${fmt(etpNuevo)}/km, ` +
          `sobre ${nActividades} actividad${nActividades === 1 ? "" : "es"} de los últimos ${ventanaDias} días.`,
    claseEvidencia: null, nombreClase: null, evidenceScore: null, limitado: false,
    confianzaAnterior: confAnterior, confianzaNueva: confNueva,
    stravaId: null, fechaActividad: null,
    contribuciones: [{ fuente: "Critical Speed", deltaSegKm: Math.round(delta), peso: 1.0 }],
  };
}

/** Una sesión ejecutada movió el ETP. */
export function porSesion(
  fecha: string, etpAnterior: number, etpNuevo: number,
  clase: string, nombreClase: string, evidenceScore: number,
  limitado: boolean, razon: string,
  stravaId: string | null, fechaActividad: string | null,
  confAnterior: number | null, confNueva: number | null,
): Omit<EntradaLedger, "registradoEn"> {
  const delta = etpNuevo - etpAnterior;
  const causa: CausaCambio = clase === "A" ? "carrera" : clase === "B" ? "test" : "tempo";
  const masRapido = delta < 0;

  return {
    fecha, etpAnterior, etpNuevo, cambioSegKm: Math.round(delta),
    causa,
    explicacion: delta === 0
      ? razon
      : `Tu ritmo umbral pasa de ${fmt(etpAnterior)} a ${fmt(etpNuevo)}/km ` +
        `(${Math.abs(Math.round(delta))} s/km más ${masRapido ? "rápido" : "lento"}). ${razon}`,
    claseEvidencia: clase, nombreClase, evidenceScore, limitado,
    confianzaAnterior: confAnterior, confianzaNueva: confNueva,
    stravaId, fechaActividad,
    contribuciones: [{ fuente: nombreClase, deltaSegKm: Math.round(delta), peso: 1.0 }],
  };
}

/**
 * Hubo evidencia, pero contradecía fuertemente al modelo. El motor NO actualizó.
 *
 *   «Una única observación no debe invalidar un modelo bien establecido si
 *    contradice fuertemente la evidencia previa.»
 *
 * Se registra igual: que el motor haya visto algo y decidido esperar es
 * información, no ruido.
 */
export function porConflicto(
  fecha: string, etpActual: number, etpSugerido: number,
  clase: string, razon: string,
  stravaId: string | null, fechaActividad: string | null,
  confAnterior: number | null, confNueva: number | null,
): Omit<EntradaLedger, "registradoEn"> {
  const diff = Math.abs(Math.round(etpSugerido - etpActual));
  return {
    fecha, etpAnterior: etpActual, etpNuevo: etpActual, cambioSegKm: 0,
    causa: "evidence_conflict",
    explicacion: `Este esfuerzo sugería un ritmo umbral de ${fmt(etpSugerido)}/km, ` +
      `${diff} s/km distinto del actual. El motor no lo aplicó: una sola observación ` +
      "no invalida un modelo establecido. Se redujo la confianza y se espera una segunda evidencia. " +
      razon,
    claseEvidencia: clase, nombreClase: null, evidenceScore: null, limitado: true,
    confianzaAnterior: confAnterior, confianzaNueva: confNueva,
    stravaId, fechaActividad,
    contribuciones: [],
  };
}

/** La ventana ganadora cambió (90 <-> 120 días). */
export function porCambioVentana(
  fecha: string, etpAnterior: number, etpNuevo: number,
  ventanaAnterior: number, ventanaNueva: number, razon: string,
  confAnterior: number | null, confNueva: number,
): Omit<EntradaLedger, "registradoEn"> {
  return {
    fecha, etpAnterior, etpNuevo, cambioSegKm: Math.round(etpNuevo - etpAnterior),
    causa: "cambio_ventana",
    explicacion: `El motor cambió la ventana de evidencia de ${ventanaAnterior} a ${ventanaNueva} días. ${razon}`,
    claseEvidencia: null, nombreClase: null, evidenceScore: null, limitado: false,
    confianzaAnterior: confAnterior, confianzaNueva: confNueva,
    stravaId: null, fechaActividad: null,
    contribuciones: [{ fuente: `Critical Speed (${ventanaNueva}d)`, deltaSegKm: Math.round(etpNuevo - etpAnterior), peso: 1.0 }],
  };
}

/** El motor perdió la capacidad de estimar: sin evidencia suficiente. */
export function porSinEvidencia(
  fecha: string, etpAnterior: number | null, razon: string,
): Omit<EntradaLedger, "registradoEn"> {
  return {
    fecha, etpAnterior, etpNuevo: null, cambioSegKm: 0,
    causa: "sin_evidencia",
    explicacion: `El motor ya no puede estimar tu ritmo umbral con fiabilidad. ${razon}`,
    claseEvidencia: null, nombreClase: null, evidenceScore: null, limitado: false,
    confianzaAnterior: null, confianzaNueva: 0,
    stravaId: null, fechaActividad: null,
    contribuciones: [],
  };
}

// ============================================================================
// LECTURA
// ============================================================================

/** El ledger de los últimos N días, del más reciente al más antiguo. */
export async function leerLedger(uid: string, dias = DIAS_MEMORIA): Promise<EntradaLedger[]> {
  const desde = isoDay(new Date(Date.now() - dias * 86400000));
  const snap = await db.collection(`users/${uid}/etpLedger`)
    .where("fecha", ">=", desde).get();

  return snap.docs
    .map((d: FirebaseFirestore.QueryDocumentSnapshot) => d.data() as EntradaLedger)
    .sort((a: EntradaLedger, b: EntradaLedger) => b.registradoEn - a.registradoEn);
}

/** Purga las entradas fuera de la memoria de 60 días. */
export async function purgarLedger(uid: string, hoy: string): Promise<number> {
  const limite = isoDay(new Date(new Date(hoy + "T12:00:00Z").getTime() - DIAS_MEMORIA * 86400000));
  const viejas = await db.collection(`users/${uid}/etpLedger`)
    .where("fecha", "<", limite).get();
  if (viejas.empty) return 0;

  const batch = db.batch();
  viejas.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => batch.delete(d.ref));
  await batch.commit();
  return viejas.size;
}