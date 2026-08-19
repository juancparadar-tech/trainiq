import { db } from "./lib/firestore";
import { lunesDeFecha, semanaIdxDeFecha } from "./sesiones";

const FAMILIAS_DURAS = new Set(["umbral","vo2","intervalos","tempo","series","carrera","test"]);

function isoMasDias(iso: string, n: number): string {
  return new Date(new Date(iso + "T12:00:00Z").getTime() + n * 86400000)
    .toISOString().slice(0, 10);
}
function ejeDeSesion(s: any): string | null {
  return s?.eje || s?.prescripcion?.eje || s?.prescripcion?.familia || s?.familia || null;
}
function esDura(s: any): boolean {
  if (!s) return false;
  return FAMILIAS_DURAS.has((ejeDeSesion(s) || "").toLowerCase());
}
export interface MoverResultado {
  ok: boolean;
  motivo?: string;
  intercambio?: boolean;
  advertencias?: string[];
}
/**
 * semanaIdx/semanaPlan del destino: primero se busca una sesión vecina en la
 * misma semana calendario (lunes-domingo) de la que heredarlo. Si la semana
 * destino no tiene ninguna otra sesión con semanaIdx guardado —p. ej. mover a
 * una semana donde el resto son descansos, o la primera sesión que se toca
 * ahí— ANTES esto devolvía null y el llamador conservaba el semanaIdx de
 * ORIGEN sin darse cuenta, dejando la sesión archivada bajo el encabezado de
 * una semana distinta a su fecha real. Con el mismo respaldo que ya usa
 * agendarSesionExtra en index.ts: si no hay vecina, se calcula directo desde
 * `inicioPlan` (semanaIdxDeFecha, sesiones.ts) — una sola fuente de verdad
 * para esta cuenta, no una tercera copia de la fórmula.
 */
async function semanaDeFecha(
  uid: string, fecha: string, inicioPlan: string | null,
): Promise<{ semanaIdx: number | null; semanaPlan: number | null }> {
  const lun = lunesDeFecha(fecha);
  const dom = isoMasDias(lun, 6);
  const vecinas = await db.collection(`users/${uid}/sessions`)
    .where("fecha", ">=", lun).where("fecha", "<=", dom).get();
  for (const d of vecinas.docs) {
    const v = d.data() as any;
    if (v.semanaIdx !== undefined && v.semanaIdx !== null) {
      return { semanaIdx: v.semanaIdx, semanaPlan: v.semanaPlan ?? null };
    }
  }
  if (inicioPlan) {
    const semanaIdx = semanaIdxDeFecha(inicioPlan, fecha);
    return { semanaIdx, semanaPlan: semanaIdx + 1 };
  }
  return { semanaIdx: null, semanaPlan: null };
}

export async function moverSesion(uid: string, fechaOrigen: string, fechaDestino: string): Promise<MoverResultado> {
  if (fechaOrigen === fechaDestino) {
    return { ok: false, motivo: "El origen y el destino son el mismo día." };
  }
  const refO = db.doc(`users/${uid}/sessions/${fechaOrigen}`);
  const refD = db.doc(`users/${uid}/sessions/${fechaDestino}`);
  const [snapO, snapD] = await Promise.all([refO.get(), refD.get()]);

  if (!snapO.exists) return { ok: false, motivo: "No hay entreno en el día de origen." };
  const sO = snapO.data() as any;
  if (sO.estado === "ejecutada" || sO.estado === "saltada") {
    return { ok: false, motivo: "No se puede mover un entreno ya ejecutado." };
  }

  const sD = snapD.exists ? (snapD.data() as any) : null;
  const intercambio = !!sD;
  if (sD && (sD.estado === "ejecutada" || sD.estado === "saltada")) {
    return { ok: false, motivo: "El día destino ya tiene un entreno ejecutado." };
  }

  // Reglas de distribución: avisar (no bloquear) si el cambio deja dos duras juntas.
  const advertencias: string[] = [];
  const vecina = async (fecha: string, off: number) => {
    if (isoMasDias(fecha, off) === fechaOrigen) return null;   // ignora la que se movió
    const d = await db.doc(`users/${uid}/sessions/${isoMasDias(fecha, off)}`).get();
    return d.exists ? d.data() : null;
  };
  if (esDura(sO)) {
    const antes = await vecina(fechaDestino, -1);
    const despues = await vecina(fechaDestino, 1);
    if (esDura(antes)) advertencias.push("Queda una sesión exigente el día anterior: podrías llegar cansado.");
    if (esDura(despues)) advertencias.push("Hay una sesión exigente el día siguiente: dos días duros seguidos.");
  }

  const planSnap = await db.doc(`users/${uid}/plan/current`).get();
  const inicioPlan: string | null = (planSnap.data() as any)?.inicioPlan || null;
  const semDest = await semanaDeFecha(uid, fechaDestino, inicioPlan);
  const semOrig = await semanaDeFecha(uid, fechaOrigen, inicioPlan);

  const batch = db.batch();
  // Origen -> destino
  const nuevaO = { ...sO, fecha: fechaDestino, movidoManual: true,
    ...(semDest.semanaIdx !== null ? { semanaIdx: semDest.semanaIdx, semanaPlan: semDest.semanaPlan } : {}) };
  batch.set(refD, nuevaO, { merge: false });
  if (intercambio) {
    // Destino -> origen (swap)
    const nuevaD = { ...sD, fecha: fechaOrigen, movidoManual: true,
      ...(semOrig.semanaIdx !== null ? { semanaIdx: semOrig.semanaIdx, semanaPlan: semOrig.semanaPlan } : {}) };
    batch.set(refO, nuevaD, { merge: false });
  } else {
    batch.delete(refO);
  }
  await batch.commit();

  return { ok: true, intercambio, advertencias };
}
