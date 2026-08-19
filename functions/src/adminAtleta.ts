/**
 * REVISIÓN DEL ATLETA — vista de coach
 * ---------------------------------------------------------------------------
 * El panel de admin responde "¿funciona la app?". Esto responde otra pregunta
 * distinta: "¿está el motor prescribiendo bien?".
 *
 * Para auditar el motor hace falta ver, entreno a entreno, QUÉ pidió el plan y
 * QUÉ hizo el atleta — y el veredicto que el propio motor se dio. Cuando el
 * motor se equivoca de forma sistemática (siempre pide más de lo que la persona
 * puede, o siempre se queda corto) el patrón sólo aparece en la serie completa,
 * no en un entreno suelto.
 *
 * Un callable aparte de `adminPanel` a propósito: esto son ~200 lecturas de un
 * solo atleta y se abre bajo demanda, mientras el panel general lee poco de
 * muchos. Mezclarlos haría lento lo que se usa siempre para servir lo que se
 * usa a veces.
 *
 * Ubicación: functions/src/adminAtleta.ts
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { FieldPath } from "firebase-admin/firestore";
import { db } from "./lib/firestore";
import { assertAdmin } from "./lib/adminGate";
import { calcularReadiness } from "./readiness";

const DIA = 86400000;
const isoDia = (t: number) => new Date(t).toISOString().slice(0, 10);
const r1 = (v: any) => (typeof v === "number" ? Math.round(v * 10) / 10 : null);

/** Ritmo en segundos por km. null si no hay con qué calcularlo. */
function ritmoSeg(distanciaM?: number, tiempoS?: number): number | null {
  if (!distanciaM || !tiempoS || distanciaM < 100) return null;
  return Math.round(tiempoS / (distanciaM / 1000));
}

/**
 * Cuánto se desvió el entreno de lo prescrito, en duración.
 *
 * En porcentaje y no en minutos porque 10 minutos de más en un rodaje de 40 es
 * un entreno distinto, y en una tirada de 150 es ruido.
 */
function desvioDuracion(prescritoMin?: number, ejecutadoS?: number): number | null {
  if (!prescritoMin || !ejecutadoS) return null;
  const ejecMin = ejecutadoS / 60;
  return Math.round(((ejecMin - prescritoMin) / prescritoMin) * 100);
}

export const adminAtletaDetalle = onCall(
  { timeoutSeconds: 120, memory: "512MiB" },
  async (req) => {
    await assertAdmin(req.auth?.uid);

    const uid = String(req.data?.uid || "");
    if (!uid) throw new HttpsError("invalid-argument", "Falta uid");
    // Techo en 400 (no 365 justo) para que el toggle de "1 año" del panel
    // nunca se quede corto por husos horarios/redondeos de fecha.
    const dias = Math.max(7, Math.min(400, Number(req.data?.dias) || 60));

    const ahora = Date.now();
    const desde = isoDia(ahora - dias * DIA);

    const [usuario, sesiones, actividades, estados, wellness, plan, cfg, ledger, cruzado] =
      await Promise.all([
        getAuth().getUser(uid).catch(() => null),
        db.collection(`users/${uid}/sessions`).where("fecha", ">=", desde).get().catch(() => null),
        db.collection(`users/${uid}/actividades`).where("fecha", ">=", desde).get().catch(() => null),
        db.collection(`users/${uid}/state`)
          .orderBy(FieldPath.documentId(), "desc").limit(dias).get().catch(() => null),
        db.collection(`users/${uid}/wellness`).where("fecha", ">=", desde).get().catch(() => null),
        db.doc(`users/${uid}/plan/current`).get().catch(() => null),
        db.doc(`users/${uid}/planConfig/current`).get().catch(() => null),
        db.collection(`users/${uid}/etpLedger`).orderBy("at", "desc").limit(30).get().catch(() => null),
        db.collection(`users/${uid}/crossTraining`).where("fecha", ">=", desde).get().catch(() => null),
      ]);

    const pl = (plan?.data() as any) || {};
    const cf = (cfg?.data() as any) || {};

    /* ---------- Entrenos: prescrito contra ejecutado ---------- */
    const entrenos = (sesiones?.docs || []).map((d) => {
      const s = d.data() as any;
      const p = s.prescripcion || {};
      const e = s.ejecucion || null;
      const an = s.analisis || {};

      const ritmo = e ? ritmoSeg(e.distanciaM, e.movingTimeS) : null;
      return {
        id: d.id,
        fecha: s.fecha,
        semana: s.semanaIdx ?? null,
        origen: "plan" as const,
        familia: p.familia || null,
        titulo: p.titulo || null,
        // Prescrito
        pMin: p.duracionMin ?? null,
        pZona: p.zona ?? null,
        pTss: r1(p.tssEstimado),
        pEstructura: p.estructura || null,
        // Ejecutado
        estado: s.estado || (e ? "ejecutada" : "pendiente"),
        eMin: e ? Math.round((e.movingTimeS || 0) / 60) : null,
        eKm: e && e.distanciaM ? Math.round((e.distanciaM / 1000) * 10) / 10 : null,
        eRitmo: ritmo,
        eFcMedia: e?.fcMedia ?? null,
        eFcMax: e?.fcMax ?? null,
        eDesnivel: e?.desnivelM ?? null,
        zonas: e?.distribZonas || s.distribZonas || null,
        // Veredicto del motor: es lo que se está auditando.
        grado: an.grado || an.cumplimiento || null,
        deriva: r1(an.deriva),
        desvioMin: desvioDuracion(p.duracionMin, e?.movingTimeS),
        notaMotor: an.nota || an.motivo || null,
        enviadoReloj: !!s.enviadoIntervals || !!s.enviadoAt,
      };
    });

    // Las carreras libres importan para el motor tanto como las del plan: son
    // carga que no pidió nadie y explica desviaciones de fatiga.
    const libres = (actividades?.docs || []).map((d) => {
      const a = d.data() as any;
      return {
        id: d.id,
        fecha: a.fecha,
        semana: null,
        origen: "libre" as const,
        familia: null,
        titulo: a.nombre || "Carrera libre",
        pMin: null, pZona: null, pTss: null, pEstructura: null,
        estado: "ejecutada",
        eMin: Math.round((a.movingTimeS || 0) / 60),
        eKm: a.distanciaM ? Math.round((a.distanciaM / 1000) * 10) / 10 : null,
        eRitmo: ritmoSeg(a.distanciaM, a.movingTimeS),
        eFcMedia: a.fcMedia ?? null,
        eFcMax: a.fcMax ?? null,
        eDesnivel: a.desnivelM ?? null,
        zonas: a.distribZonas || null,
        grado: null, deriva: null, desvioMin: null, notaMotor: null,
        enviadoReloj: false,
      };
    });

    // Entrenamiento cruzado: se muestra pero no cuenta para la carga, y por eso
    // lleva su propio origen — si se mezclara con las libres, el coach creeria
    // que el motor lo esta viendo.
    const cruz = (cruzado?.docs || []).map((d) => {
      const c = d.data() as any;
      return {
        id: d.id,
        fecha: c.fecha,
        semana: null,
        origen: "cruzado" as const,
        familia: c.tipo || "otro",
        titulo: c.nombre || "Entreno cruzado",
        pMin: null, pZona: null, pTss: null, pEstructura: null,
        estado: "ejecutada",
        eMin: Math.round((c.movingTimeS || 0) / 60),
        eKm: c.distanciaM ? Math.round((c.distanciaM / 1000) * 10) / 10 : null,
        eRitmo: null,
        eFcMedia: c.fcMedia ?? null,
        eFcMax: c.fcMax ?? null,
        eDesnivel: c.desnivelM ?? null,
        zonas: null,
        grado: null, deriva: null, desvioMin: null, notaMotor: null,
        enviadoReloj: false,
        deporte: c.sport || null,
      };
    });

    const todos = [...entrenos, ...libres, ...cruz].sort((a, b) => b.fecha.localeCompare(a.fecha));

    /* ---------- Serie de estado: la trayectoria del motor ---------- */
    // readiness: la misma función pura que usa el motor real (readiness.ts),
    // no una reimplementación en el frontend — así el número que ve el coach
    // es exactamente el que gobernó la prescripción de ese día.
    const serie = (estados?.docs || []).map((d) => {
      const s = d.data() as any;
      const tsbNum = typeof s.tsb === "number" ? s.tsb : null;
      const ctlNum = typeof s.ctl === "number" ? s.ctl : null;
      return {
        fecha: d.id,
        ctl: r1(s.ctl), atl: r1(s.atl), tsb: r1(s.tsb),
        carga: r1(s.cargaDia ?? s.tss ?? s.load),
        readiness: (tsbNum !== null && ctlNum !== null)
          ? calcularReadiness(tsbNum, ctlNum).readiness : null,
      };
    }).reverse();

    const bienestar = (wellness?.docs || []).map((d) => {
      const w = d.data() as any;
      return {
        fecha: w.fecha || d.id,
        sueño: w.sleepSecs ? Math.round((w.sleepSecs / 3600) * 10) / 10 : null,
        calidad: w.sleepScore ?? null,
        hrv: r1(w.hrv),
        pulsoReposo: w.restingHR ?? null,
        pasos: w.steps ?? null,
      };
    }).sort((a, b) => a.fecha.localeCompare(b.fecha));

    /* ---------- Diagnóstico del motor ---------- */
    const hechas = entrenos.filter((e) => e.estado === "ejecutada");
    const conDesvio = hechas.filter((e) => e.desvioMin !== null);
    const saltadas = entrenos.filter(
      (e) => e.estado !== "ejecutada" && e.familia && e.familia !== "descanso"
        && e.fecha < isoDia(ahora),
    );

    // El sesgo es la señal más útil de todas: si la mediana de desvíos es
    // negativa de forma consistente, el motor prescribe por encima de lo que
    // esta persona puede sostener, y hay que mirar su ETP, no su voluntad.
    const desvios = conDesvio.map((e) => e.desvioMin as number).sort((a, b) => a - b);
    const medianaDesvio = desvios.length
      ? desvios[Math.floor(desvios.length / 2)] : null;

    // Por familia: revela si falla en un tipo concreto (p. ej. siempre se pasa
    // en los rodajes y se queda corto en las series).
    const porFamilia: Record<string, { n: number; hechas: number; desvio: number[] }> = {};
    entrenos.forEach((e) => {
      const f = e.familia;
      if (!f || f === "descanso") return;
      porFamilia[f] = porFamilia[f] || { n: 0, hechas: 0, desvio: [] };
      porFamilia[f].n++;
      if (e.estado === "ejecutada") {
        porFamilia[f].hechas++;
        if (e.desvioMin !== null) porFamilia[f].desvio.push(e.desvioMin);
      }
    });
    const familias = Object.entries(porFamilia).map(([familia, v]) => ({
      familia,
      prescritas: v.n,
      ejecutadas: v.hechas,
      adherencia: v.n ? Math.round((v.hechas / v.n) * 100) : null,
      desvioMedio: v.desvio.length
        ? Math.round(v.desvio.reduce((a, x) => a + x, 0) / v.desvio.length) : null,
    })).sort((a, b) => b.prescritas - a.prescritas);

    const grados: Record<string, number> = {};
    hechas.forEach((e) => { if (e.grado) grados[e.grado] = (grados[e.grado] || 0) + 1; });

    // Señales redactadas: lo que le diría un coach a otro mirando esta ficha.
    const señales: { txt: string; nivel: "info" | "warn" | "mal" }[] = [];
    if (medianaDesvio !== null && desvios.length >= 4) {
      if (medianaDesvio <= -15) señales.push({
        nivel: "mal",
        txt: `Se queda ${Math.abs(medianaDesvio)}% corto de forma sistemática: el motor prescribe más de lo sostenible.`,
      });
      else if (medianaDesvio >= 15) señales.push({
        nivel: "warn",
        txt: `Hace ${medianaDesvio}% más de lo prescrito: el motor va por debajo de su capacidad real.`,
      });
      else señales.push({ nivel: "info", txt: "Duración prescrita bien calibrada." });
    }
    if (saltadas.length >= 3) señales.push({
      nivel: "warn",
      txt: `${saltadas.length} sesiones prescritas sin ejecutar. Revisar si el volumen o los días encajan con su vida.`,
    });
    const sinZonas = hechas.filter((e) => !e.zonas || !Object.keys(e.zonas).length).length;
    if (hechas.length && sinZonas / hechas.length > 0.5) señales.push({
      nivel: "info",
      txt: "Más de la mitad de sus entrenos no tienen zonas de FC: el motor está calibrando a ciegas.",
    });
    const libresPct = todos.length ? libres.length / todos.length : 0;
    if (libresPct > 0.5 && libres.length >= 4) señales.push({
      nivel: "warn",
      txt: "Corre más por su cuenta que siguiendo el plan. El plan no le está sirviendo como guía.",
    });
    const minCruz = cruz.reduce((a, c) => a + (c.eMin || 0), 0);
    if (minCruz >= 180) {
      const porSemana = Math.round(minCruz / Math.max(1, dias / 7));
      señales.push({
        nivel: "info",
        txt: `Hace ${porSemana} min/semana de otro deporte (${cruz.length} sesiones). El motor no lo cuenta como carga: puede explicar fatiga que no aparece en sus números.`,
      });
    }

    if (serie.length >= 14) {
      const ctlIni = serie[0].ctl, ctlFin = serie[serie.length - 1].ctl;
      if (ctlIni && ctlFin && ctlFin < ctlIni * 0.9) señales.push({
        nivel: "mal",
        txt: `Su base cayó de ${ctlIni} a ${ctlFin} en el periodo. Está desentrenando con un plan activo.`,
      });
    }

    return {
      generadoAt: ahora,
      dias,
      atleta: {
        uid,
        email: usuario?.email || null,
        nombre: usuario?.displayName || null,
        objetivo: cf?.objetivo?.tipo || cf?.objetivo?.distancia || null,
        fechaCarrera: cf?.objetivo?.fechaCarrera || pl?.fechaCarrera || null,
        diasSemana: cf?.diasDisponibles?.length || cf?.diasSemana || null,
        fcmax: pl?.fcmax || null,
        umbralSegPorKm: pl?.umbralSegPorKm || null,
        diagnosticoETP: pl?.diagnosticoETP || null,
        banderasETP: (pl?.incertidumbre?.banderas as any[]) || null,
        momento: pl?.momento || null,
        ctlPico: r1(pl?.ctlPico),
        planGeneradoEn: pl?.generadoEn || null,
      },
      entrenos: todos,
      serie,
      bienestar,
      diagnostico: {
        prescritas: entrenos.filter((e) => e.familia && e.familia !== "descanso").length,
        ejecutadas: hechas.length,
        saltadas: saltadas.length,
        libres: libres.length,
        cruzados: cruz.length,
        minCruzados: cruz.reduce((a, c) => a + (c.eMin || 0), 0),
        medianaDesvio,
        grados,
        familias,
        señales,
      },
      etpLedger: (ledger?.docs || []).map((d) => {
        const l = d.data() as any;
        return {
          at: l.at || null,
          etp: r1(l.etp ?? l.valor),
          fuente: l.fuente || l.origen || null,
          nota: l.nota || l.motivo || null,
        };
      }),
    };
  },
);
