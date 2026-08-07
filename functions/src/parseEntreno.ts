/**
 * PARSER DE GRAMÁTICA — entreno del coach externo → bloques estructurados.
 * DETERMINISTA. No adivina prosa (eso lo hace la IA aparte). Solo gramática:
 *
 *   [fase] <medida> <ritmo>              ej: "calentamiento 15min 7:00"
 *   Nx (<medida> <ritmo> + <medida> <ritmo> + ...)   ej: "10x (3min 5:40 + 1min 7:00)"
 *
 *   fase   : calentamiento|enfriamiento|trabajo|recuperacion (opcional → trabajo)
 *   medida : "15min" (tiempo) | "3km" (distancia)
 *   ritmo  : "6:40" (min:seg por km), valor único
 *
 * Líneas que no matchean NO se adivinan: se devuelven con { error }.
 */

export interface PasoParsed {
  tipo: "calentamiento" | "trabajo" | "recuperacion" | "enfriamiento";
  durMin?: number;
  distKm?: number;
  paceMinSegKm?: number;   // lento (número mayor)
  paceMaxSegKm?: number;   // rápido (número menor) — solo si el coach dio rango
  controlador?: "pace" | "hr";  // "hr" cuando el coach prescribe por zona de FC
  zonaHR?: "Z1" | "Z2" | "Z3" | "Z4" | "Z5";
}
export interface BloqueParsed { reps: number; pasos: PasoParsed[]; }
export interface LineaResultado {
  ok: boolean;
  bloque?: BloqueParsed;
  error?: string;
  textoOriginal: string;
}

const FASES: Record<string, PasoParsed["tipo"]> = {
  calentamiento: "calentamiento", cal: "calentamiento", warmup: "calentamiento",
  enfriamiento: "enfriamiento", enf: "enfriamiento", cooldown: "enfriamiento",
  recuperacion: "recuperacion", "recuperación": "recuperacion", rec: "recuperacion",
  trabajo: "trabajo", main: "trabajo",
};

/** "6:40" → 400 (seg/km). null si no es ritmo válido. */
function paceUno(s: string): number | null {
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}
/** "6:40" -> {min:400}. "6:30-6:40" -> {min:400(lento), max:390(rápido)}. null si inválido. */
function pace(s: string): { min: number; max?: number } | null {
  const rango = s.match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
  if (rango) {
    const a = paceUno(rango[1]), b = paceUno(rango[2]);
    if (a == null || b == null) return null;
    return { min: Math.max(a, b), max: Math.min(a, b) };  // min=lento, max=rápido
  }
  const u = paceUno(s);
  return u == null ? null : { min: u };
}
/** "z4"/"Z4" -> "Z4". null si no es zona. */
function zona(s: string): "Z1"|"Z2"|"Z3"|"Z4"|"Z5" | null {
  const m = s.match(/^z([1-5])$/i);
  return m ? ("Z" + m[1]) as any : null;
}

/** "15min"→{durMin:15}  "3km"→{distKm:3}  "0.4km"→{distKm:0.4}. null si inválido. */
function medida(s: string): { durMin?: number; distKm?: number } | null {
  let m = s.match(/^(\d+(?:\.\d+)?)\s*min$/i);
  if (m) return { durMin: parseFloat(m[1]) };
  m = s.match(/^(\d+(?:\.\d+)?)\s*km$/i);
  if (m) return { distKm: parseFloat(m[1]) };
  return null;
}

/** Parsea un solo paso: "[fase] <medida> <ritmo>". */
function parsePaso(txt: string, tipoPorDefecto: PasoParsed["tipo"] = "trabajo"): PasoParsed | null {
  const toks = txt.trim().split(/\s+/);
  let tipo = tipoPorDefecto;
  if (toks.length && FASES[toks[0].toLowerCase()]) {
    tipo = FASES[toks[0].toLowerCase()];
    toks.shift();
  }
  if (toks.length < 1) return null;
  const med = medida(toks[0]);
  if (!med) return null;
  // Calentamiento/enfriamiento/recuperación PUEDEN ir sin ritmo (trote suave por sensación).
  // El trabajo NO: ahí el ritmo es la prescripción.
  const fasesSuaves = tipo === "calentamiento" || tipo === "enfriamiento" || tipo === "recuperacion";
  if (toks.length < 2) {
    return fasesSuaves ? { tipo, ...med } : null;
  }
  // ¿zona de FC? "3km z4" -> controlador HR
  const z = zona(toks[1]);
  if (z) return { tipo, ...med, controlador: "hr", zonaHR: z };
  // ¿ritmo (único o rango)? "16km 6:40" o "5km 6:30-6:40"
  const pc = pace(toks[1]);
  if (!pc) return fasesSuaves ? { tipo, ...med } : null;
  return { tipo, ...med, paceMinSegKm: pc.min, ...(pc.max != null ? { paceMaxSegKm: pc.max } : {}) };
}

/** Parsea una línea completa. */
export function parseLinea(linea: string): LineaResultado {
  const txt = linea.trim();
  if (!txt) return { ok: false, error: "vacía", textoOriginal: linea };

  // ¿Repetición? "Nx (...)"
  const rep = txt.match(/^(\d+)\s*x\s*\((.+)\)\s*$/i);
  if (rep) {
    const reps = parseInt(rep[1], 10);
    const partes = rep[2].split("+").map((p) => p.trim());
    const pasos: PasoParsed[] = [];
    for (const p of partes) {
      const paso = parsePaso(p);
      if (!paso) return { ok: false, error: `paso no reconocido: "${p}"`, textoOriginal: linea };
      pasos.push(paso);
    }
    return { ok: true, bloque: { reps, pasos }, textoOriginal: linea };
  }

  // Paso simple (reps = 1)
  const paso = parsePaso(txt);
  if (!paso) return { ok: false, error: "no reconocida", textoOriginal: linea };
  return { ok: true, bloque: { reps: 1, pasos: [paso] }, textoOriginal: linea };
}

/** Parsea un entreno completo (varias líneas). Devuelve resultado por línea. */
export function parseEntreno(texto: string): LineaResultado[] {
  return texto.split("\n").map((l) => l.trim()).filter((l) => l.length > 0).map(parseLinea);
}

/** seg/km → "6:40". */
function paceTxt(seg?: number): string {
  if (seg == null) return "";
  const m = Math.floor(seg / 60), s = seg % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
const TIPO_LBL: Record<string, string> = {
  calentamiento: "Calentamiento", enfriamiento: "Enfriamiento",
  recuperacion: "Recuperación", trabajo: "",
};
/** Un paso → texto legible: "15 min a 7:00/km", "5 km a 6:40-6:30/km", "3 km en Z4 (FC)". */
function pasoTxt(p: PasoParsed): string {
  const med = p.distKm != null ? `${p.distKm} km` : `${p.durMin} min`;
  let objetivo = "";
  if (p.controlador === "hr" && p.zonaHR) {
    objetivo = ` en ${p.zonaHR} (FC)`;
  } else if (p.paceMinSegKm != null && p.paceMaxSegKm != null) {
    // rango: rápido-lento para que se lea natural (6:30-6:40)
    objetivo = ` a ${paceTxt(p.paceMaxSegKm)}-${paceTxt(p.paceMinSegKm)}/km`;
  } else if (p.paceMinSegKm != null) {
    objetivo = ` a ${paceTxt(p.paceMinSegKm)}/km`;
  }
  const lbl = TIPO_LBL[p.tipo];
  return (lbl ? lbl + ": " : "") + med + objetivo;
}
/** Bloques → descripción legible en español para que la atleta confirme. */
export function describirBloques(bloques: BloqueParsed[]): string {
  return bloques.map((b) => {
    if (b.reps > 1) {
      return `${b.reps}× (${b.pasos.map(pasoTxt).join(" + ")})`;
    }
    return b.pasos.map(pasoTxt).join(" + ");
  }).join(" · ");
}
/** Duración estimada en minutos (distancia se convierte con su ritmo). */
export function duracionEstimada(bloques: BloqueParsed[]): number {
  let seg = 0;
  for (const b of bloques) {
    for (const p of b.pasos) {
      const porPaso = p.durMin != null
        ? p.durMin * 60
        : (p.distKm != null && p.paceMinSegKm != null ? p.distKm * p.paceMinSegKm : 0);
      seg += porPaso * b.reps;
    }
  }
  return Math.round(seg / 60);
}
