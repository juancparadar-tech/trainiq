/**
 * Threshold — Histórico de umbral y estado (B2).
 * ------------------------------------------------------------------
 * PROPÓSITO
 * El motor calcula el umbral con la forma reciente del atleta. Ese valor cambia
 * conforme entrena (o se detrena). Guardar cada cálculo con su fecha permite,
 * más adelante, graficar la EVOLUCIÓN del atleta: ¿mi umbral está mejorando?
 *
 * HONESTIDAD DE DATOS
 * No reconstruimos el pasado: no se puede inventar un umbral de hace meses.
 * La serie arranca el día que se despliega esto y crece hacia adelante.
 *
 * GRANULARIDAD
 * Una entrada por DÍA (id del documento = YYYY-MM-DD). Si el atleta regenera el
 * plan varias veces en el mismo día, la última sobrescribe: es el valor más
 * fresco (puede incluir una carrera de esa misma mañana).
 *
 * Colección: users/{uid}/umbralHistory/{YYYY-MM-DD}
 */
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { db } from "./lib/firestore";

/** Una entrada del histórico: el umbral y el estado del atleta ese día. */
export interface UmbralSnapshot {
  fecha: string;                    // YYYY-MM-DD (== id del doc)
  umbralSegPorKm: number | null;    // ritmo umbral (seg/km) o null si no se pudo calcular
  fcUmbral: number | null;          // FC umbral usada en el cálculo
  ctl: number | null;               // condición (fitness)
  atl: number | null;               // fatiga
  tsb: number | null;               // forma
  motivo: string | null;            // explicación del cálculo (o por qué fue null)
  at: number;                       // epoch ms del guardado
}

/**
 * Guarda (o sobrescribe) el snapshot del día. Idempotente por fecha.
 * Se llama desde generatePlan, después de calcular umbral y estado.
 * Nunca lanza: un fallo aquí no debe impedir que el atleta reciba su plan.
 */
export async function guardarSnapshotUmbral(
  uid: string,
  fecha: string,
  datos: Omit<UmbralSnapshot, "fecha" | "at">,
): Promise<void> {
  try {
    const snap: UmbralSnapshot = { fecha, ...datos, at: Date.now() };
    await db.doc(`users/${uid}/umbralHistory/${fecha}`).set(snap);
  } catch (e) {
    // El histórico es un "nice to have": si falla, el plan igual se entrega.
    console.error(`No se pudo guardar el snapshot de umbral (${fecha}):`, (e as Error).message);
  }
}

/**
 * Devuelve el histórico de umbral del atleta, ordenado por fecha ascendente.
 * `desdeFecha` opcional (YYYY-MM-DD) para acotar el rango.
 */
export const historicoUmbral = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");

  const desdeFecha = typeof req.data?.desdeFecha === "string" ? req.data.desdeFecha : null;

  let q = db.collection(`users/${uid}/umbralHistory`).orderBy("fecha", "asc");
  if (desdeFecha) q = q.where("fecha", ">=", desdeFecha) as any;

  const snaps = await q.get();
  const puntos: UmbralSnapshot[] = [];
  snaps.forEach((d: { data(): unknown }) => puntos.push(d.data() as UmbralSnapshot));

  return {
    puntos,
    total: puntos.length,
    // Honestidad: decirle al frontend desde cuándo hay datos, para que no
    // dibuje una gráfica engañosa con un solo punto.
    desde: puntos.length ? puntos[0].fecha : null,
    hasta: puntos.length ? puntos[puntos.length - 1].fecha : null,
    suficientesParaGraficar: puntos.length >= 3,
  };
});