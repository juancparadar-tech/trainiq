/**
 * Threshold — Detector de Desvíos (Paso 5)
 * ------------------------------------------------------------------
 * Toma los resultados del comparador (planeado vs ejecutado) y decide si
 * vale la pena SUGERIR un ajuste del plan. No cambia nada: solo detecta y sugiere.
 * El ajuste real lo hace el motor (determinista) cuando el atleta acepta.
 */

import { ResultadoComparacion } from "./index";

export interface Desvio {
  hayDesvio: boolean;
  motivo: string;          // texto corto para la tarjeta de sugerencia
  detalle: string;         // explicación un poco más larga
  saltados: number;
  diferentes: number;
  severidad: "leve" | "moderado" | "alto";
}

/**
 * Analiza los resultados de la semana en curso (o recientes) y decide si sugerir ajuste.
 * @param resultados resultados del comparador para entrenos que YA debían ejecutarse
 * @param categoriaActual categoría de estado actual (ej. "fatigado")
 * @param categoriaAlGenerar categoría que había cuando se generó el plan
 */
export function detectarDesvio(
  resultados: ResultadoComparacion[],
  categoriaActual?: string,
  categoriaAlGenerar?: string
): Desvio {
  const saltados = resultados.filter((r) => r.grado === "no_ejecutado").length;
  const diferentes = resultados.filter((r) => r.grado === "diferente").length;

  // Reglas de desvío significativo
  const muchosSaltados = saltados >= 2;
  const muchosDiferentes = diferentes >= 2;
  const cambioCategoria = !!categoriaActual && !!categoriaAlGenerar &&
    categoriaActual !== categoriaAlGenerar;

  const hayDesvio = muchosSaltados || muchosDiferentes || cambioCategoria;

  let motivo = "";
  let detalle = "";
  let severidad: Desvio["severidad"] = "leve";

  if (muchosSaltados && muchosDiferentes) {
    motivo = `Te saltaste ${saltados} entrenos y otros ${diferentes} salieron distintos a lo planeado`;
    detalle = "Tu semana real difiere bastante del plan. Ajustarlo lo pone de nuevo en línea con tu estado actual.";
    severidad = "alto";
  } else if (muchosSaltados) {
    motivo = `Te saltaste ${saltados} entrenos de esta semana`;
    detalle = "Cuando se acumulan sesiones perdidas, el plan puede volverse muy exigente respecto a tu carga real. Ajustarlo lo hace más realista.";
    severidad = saltados >= 3 ? "alto" : "moderado";
  } else if (muchosDiferentes) {
    motivo = `${diferentes} entrenos salieron distintos a lo planeado`;
    detalle = "Entrenaste con intensidades diferentes a las previstas. Ajustar el plan ayuda a que la carga siga teniendo sentido.";
    severidad = "moderado";
  } else if (cambioCategoria) {
    motivo = `Tu estado cambió de "${categoriaAlGenerar}" a "${categoriaActual}"`;
    detalle = "Tu forma o fatiga cambió desde que generaste el plan. Regenerarlo lo ajusta a cómo estás hoy.";
    severidad = "moderado";
  }

  return { hayDesvio, motivo, detalle, saltados, diferentes, severidad };
}