import { db } from "./lib/firestore";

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
async function semanaDeFecha(uid: string, fecha: string): Promise<{ semanaIdx: number | null; semanaPlan: number | null }> {
  const lunes = (iso: string) => {
    const d = new Date(iso + "T12:00:00Z");
    const dow = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - dow);
    return d.toISOString().slice(0, 10);
  };
  const lun = lunes(fecha);
  const dom = isoMasDias(lun, 6);
  const vecinas = await db.collection(`users/${uid}/sessions`)
    .where("fecha", ">=", lun).where("fecha", "<=", dom).get();
  for (const d of vecinas.docs) {
    const v = d.data() as any;
    if (v.semanaIdx !== undefined && v.semanaIdx !== null) {
      return { semanaIdx: v.semanaIdx, semanaPlan: v.semanaPlan ?? null };
    }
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

  const semDest = await semanaDeFecha(uid, fechaDestino);
  const semOrig = await semanaDeFecha(uid, fechaOrigen);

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
