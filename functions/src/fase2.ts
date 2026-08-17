/**
 * TrainIQ — Fase 2: Prioridad de eje y dosis
 * ============================================================================
 * Traduce lo que Fase 1 (`perfilEvento.ts`) ya diagnostica —qué eje importa
 * ahora (peso) y cuánto atrás está el atleta (brecha)— en UNA decisión: qué
 * eje trabajar esta semana y cuánto. Fase 1 no prescribe nada; esto tampoco
 * prescribe una sesión (eso sigue siendo `catalogo.ts` + `scheduler.ts`, sin
 * tocar), pero sí decide la prioridad y la dosis que alimentarían esa capa.
 *
 * ESTADO (ago 2026): esto corre en MODO SOMBRA. No sustituye la generación de
 * plan real de `planner/index.ts` (V2) ni `motorV3.ts` (V3) — se expone como
 * diagnóstico en el panel de admin para comparar contra lo que el motor
 * genera hoy, siguiendo el mismo patrón que ya se usó para la transición
 * V2→V3 (`decisionSombra`/`juzgarSombra`). No se conmuta hasta ver semanas de
 * acuerdo.
 *
 * DOS DECISIONES DE DISEÑO VALIDADAS POR EL COACH (ago 2026):
 *
 * 1. PRIORIDAD = peso × (1 + brechaEfectiva). Un eje importante-pero-cumplido
 *    no le gana a un eje importante-y-atrasado, pero tampoco un eje sin peso
 *    en el evento actual se cuela solo por tener una brecha grande.
 *
 * 2. DESEMPATE: ante prioridades empatadas, gana el eje con MENOR confianza
 *    (evidencia). "Ante la duda, el motor prioriza conocer antes que
 *    desarrollar" — es la misma pregunta de la sección 5 del brief del coach:
 *    ¿necesito desarrollar este eje o necesito conocerlo mejor primero?
 *
 * Los umbrales numéricos de este archivo (EPSILON_EMPATE, los factores de
 * `dosisSemana`) son [INGENIERÍA] — decisiones de diseño razonables, no
 * evidencia. Se marcan así a propósito y quedan pendientes de calibrar con
 * datos reales, igual que el resto del motor.
 */

import { Eje } from "./perfil";

// ============================================================================
// TIPOS
// ============================================================================

/** El subconjunto de una fila de `brechasDe()` que necesita este módulo. */
export interface FilaPrioridad {
  eje: Eje;
  peso: number;              // 0-1, del Target Profile (Fase 1)
  brechaEfectiva: number;    // 0-1, ya amplificada por decaimiento/abandono
  confianza: number;         // 0-1, evidencia del perfil físico (Fase 0)
  sinReferencia: boolean;    // true si el objetivo no permite derivar exigencia
}

export interface FilaConPrioridad extends FilaPrioridad {
  prioridad: number;
  /** Por qué quedó en esta posición: para auditar, no solo para mostrar. */
  razonOrden: string;
}

// ============================================================================
// FASE 2-A — RANKING DE ADAPTACIONES
// ============================================================================

/**
 * Diferencia de prioridad (en valor absoluto) por debajo de la cual dos ejes
 * se consideran empatados y el desempate por confianza decide entre ellos.
 * [INGENIERÍA] — punto de partida razonable, no evidencia. 0.03 equivale,
 * por ejemplo, a la diferencia entre dos pesos consecutivos del ranking
 * cuando la brecha es baja (0.75 vs 0.56 con brecha ~0 ya separa 0.19, muy
 * por encima de este margen; el empate real solo ocurre entre ejes cercanos
 * en peso Y brecha a la vez).
 */
export const EPSILON_EMPATE = 0.03;

/**
 * Ordena los ejes por prioridad. Nunca prioriza un eje `sinReferencia`: sin
 * exigencia derivable no hay brecha que perseguir, así que cae al final por
 * peso solo (el orden del Target Profile, sin corrección de evidencia).
 */
export function priorizarEjes(filas: FilaPrioridad[]): FilaConPrioridad[] {
  const conPrioridad = filas.map((f) => ({
    ...f,
    prioridad: f.sinReferencia
      ? f.peso * 0.5   // castigo suave: existe pero no compite por evidencia real
      : Math.round(f.peso * (1 + f.brechaEfectiva) * 1000) / 1000,
    razonOrden: "",
  }));

  conPrioridad.sort((a, b) => {
    const delta = b.prioridad - a.prioridad;
    if (Math.abs(delta) > EPSILON_EMPATE) return delta;
    // Empate: gana quien tiene MENOS confianza (conocerlo antes que desarrollarlo).
    return a.confianza - b.confianza;
  });

  // Anotar la razón después de ordenar, comparando contra el siguiente real.
  for (let i = 0; i < conPrioridad.length; i++) {
    const f = conPrioridad[i];
    if (f.sinReferencia) {
      f.razonOrden = "Sin exigencia derivable del objetivo: ordenado solo por peso del evento.";
      continue;
    }
    const siguiente = conPrioridad[i + 1];
    const empatadoConSiguiente = siguiente && !siguiente.sinReferencia
      && Math.abs(f.prioridad - siguiente.prioridad) <= EPSILON_EMPATE;
    f.razonOrden = empatadoConSiguiente
      ? `Prioridad ${f.prioridad.toFixed(2)}, empatada con ${siguiente.eje}: gana por menor confianza (${Math.round(f.confianza * 100)}% vs ${Math.round(siguiente.confianza * 100)}%).`
      : `Prioridad ${f.prioridad.toFixed(2)} = peso ${f.peso.toFixed(2)} × (1 + brecha ${f.brechaEfectiva.toFixed(2)}).`;
  }

  return conPrioridad;
}

// ============================================================================
// FASE 2-B — DOSIS
// ============================================================================

export interface DosisSemana {
  eje: Eje;
  /** Minutos EFECTIVOS adicionales que esta semana debería acumular cerca de
   *  la intensidad de este eje, por encima de lo que ya hace por mantenimiento. */
  minutosObjetivo: number;
  /** Igual que en prescripcion.ts: si la confianza es baja, la dosis se
   *  expresa en términos de esfuerzo (RPE/FC), no de ritmo exacto. */
  controlPrincipal: "ritmo" | "ritmo_con_fc" | "fc_rpe" | "solo_fc_rpe";
  nota: string;
}

/**
 * Fracción del volumen semanal base que un eje de prioridad máxima puede
 * reclamar. [INGENIERÍA, pendiente de calibrar]: 0.20 es un punto de partida
 * conservador — nunca más de una quinta parte del volumen total se dedica a
 * UN eje en una sola semana, sea cual sea su prioridad. Evita que un eje con
 * brecha enorme se coma el plan entero de golpe.
 */
export const FRACCION_MAX_UN_EJE = 0.20;

/**
 * Traduce la prioridad del eje ganador en minutos concretos, acotados por:
 *   - la fracción máxima que un solo eje puede reclamar del volumen semanal
 *   - el piso/techo de Capacidad Demostrada (DCS ya existente en capacidad.ts;
 *     este módulo NO lo recalcula, lo recibe como parámetro)
 *   - la escalera de confianza (mismo criterio que `prescripcion.ts`): con
 *     confianza baja, la dosis se expresa en esfuerzo, no en ritmo exacto.
 *
 * No decide FORMA de sesión (tempo vs cruise vs pirámide): eso es Fase 2-C,
 * catalogo.ts, y no se toca aquí.
 */
export function dosisSemana(
  ganador: FilaConPrioridad,
  volumenBaseSemanaMin: number,
  evidenceConfidence: number,
): DosisSemana {
  const fraccion = Math.min(FRACCION_MAX_UN_EJE, ganador.prioridad * FRACCION_MAX_UN_EJE / 2);
  const minutosObjetivo = Math.max(0, Math.round(volumenBaseSemanaMin * fraccion));

  const controlPrincipal: DosisSemana["controlPrincipal"] =
    evidenceConfidence > 0.70 ? "ritmo"
    : evidenceConfidence > 0.50 ? "ritmo_con_fc"
    : evidenceConfidence > 0.30 ? "fc_rpe"
    : "solo_fc_rpe";

  const nota = ganador.sinReferencia
    ? `${ganador.eje}: sin exigencia derivable del objetivo todavía; dosis de mantenimiento mínima.`
    : `${ganador.eje} es el eje prioritario (${ganador.razonOrden}). Esta semana: ~${minutosObjetivo} min ` +
      `adicionales cerca de su intensidad, ${controlPrincipal === "ritmo" ? "por ritmo" : "guiados por esfuerzo/FC (confianza insuficiente para ritmo exacto)"}.`;

  return { eje: ganador.eje, minutosObjetivo, controlPrincipal, nota };
}
