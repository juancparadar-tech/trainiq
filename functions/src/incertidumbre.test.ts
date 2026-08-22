import { describe, it, expect } from "vitest";
import {
  errorEsperado, rangoETP, detectarBanderas, votoDivergenciaExterna,
  votoDivergenciaFCRitmo, divergenciaCriticaSegKm, sesgoInfraestimacionDe, Bandera,
} from "./incertidumbre";
import { CriticalSpeedFit, MejorEsfuerzo } from "./cs";

describe("sesgoInfraestimacionDe — única fuente (antes duplicada y divergente)", () => {
  const b = (tipo: Bandera["tipo"], direccion: Bandera["direccion"]): Bandera =>
    ({ tipo, mensaje: "", direccion });

  it("sin banderas, no hay sesgo", () => {
    expect(sesgoInfraestimacionDe([])).toBe(false);
    expect(sesgoInfraestimacionDe(null)).toBe(false);
    expect(sesgoInfraestimacionDe(undefined)).toBe(false);
  });

  it("cada uno de los 3 tipos direccionales activa el sesgo si apunta a infraestima", () => {
    expect(sesgoInfraestimacionDe([b("intensidad_insuficiente", "infraestima")])).toBe(true);
    expect(sesgoInfraestimacionDe([b("divergencia_externa", "infraestima")])).toBe(true);
    // Este es el tipo que faltaba en una de las dos copias duplicadas -- el
    // bug que esta función corrige de raíz.
    expect(sesgoInfraestimacionDe([b("divergencia_fc_ritmo", "infraestima")])).toBe(true);
  });

  it("una bandera hacia sobreestima NO activa el sesgo (es la dirección contraria)", () => {
    expect(sesgoInfraestimacionDe([b("divergencia_externa", "sobreestima")])).toBe(false);
  });

  it("una bandera fuera de los 3 tipos direccionales no activa el sesgo aunque diga infraestima", () => {
    expect(sesgoInfraestimacionDe([b("sin_esfuerzo_largo", "infraestima")])).toBe(false);
  });
});

describe("errorEsperado — el intervalo crece cuando la confianza cae", () => {
  it("confianza 1.0 -> error 0 (ninguna incertidumbre epistemológica adicional)", () => {
    expect(errorEsperado(1.0)).toBe(0);
  });
  it("decrece monótonamente con la confianza", () => {
    const confs = [0.9, 0.7, 0.5, 0.3, 0.1];
    const errores = confs.map(errorEsperado);
    for (let i = 1; i < errores.length; i++) expect(errores[i]).toBeGreaterThanOrEqual(errores[i - 1]);
  });
});

describe("rangoETP — con r²=1.00 el intervalo NO debe colapsar a cero si la confianza es baja", () => {
  it("confianza baja produce un rango amplio pese a cualquier r²", () => {
    const r = rangoETP(360, 0.21); // caso real documentado: C=0.21
    expect(r.max - r.min).toBeGreaterThan(20);
    expect(r.nivel).toBe("muy baja");
  });
});

function fitBase(overrides: Partial<CriticalSpeedFit> = {}): CriticalSpeedFit {
  const esfuerzo: MejorEsfuerzo = {
    duracionS: 1800, distanciaM: 1800 * 3.0, velMediaMs: 3.0, paceSegKm: 333,
    fcMedia: 160, cvRitmo: 0.02, velMaxMs: 3.2, activityId: "a1", day: "2026-01-01",
  };
  return {
    csMs: 3.0, csPaceSegKm: 333, wPrimeM: 150, r2: 0.99, nPuntos: 3, nActividades: 3,
    duracionesUsadas: [300, 720, 1800], esfuerzos: [esfuerzo, esfuerzo, esfuerzo],
    ventanaDias: 90, diasDesdeUltimo: 10, nivelFC: "alta", fcMediaPonderada: 175,
    ...overrides,
  };
}

describe("detectarBanderas — el motor NO corrige el ETP, solo informa", () => {
  it("FC de los esfuerzos por debajo del 85% de FCmax -> bandera 'infraestima'", () => {
    const fit = fitBase({ fcMediaPonderada: 150 });
    const banderas = detectarBanderas(fit, 190, 20);
    const b = banderas.find((x) => x.tipo === "intensidad_insuficiente");
    expect(b).toBeDefined();
    expect(b!.direccion).toBe("infraestima");
  });

  it("sin esfuerzo largo (>=20min), bandera con dirección desconocida", () => {
    const corto: MejorEsfuerzo = { ...fitBase().esfuerzos[0], duracionS: 480 };
    const fit = fitBase({ esfuerzos: [corto], fcMediaPonderada: 185 });
    const b = detectarBanderas(fit, 190, 10).find((x) => x.tipo === "sin_esfuerzo_largo");
    expect(b).toBeDefined();
    expect(b!.direccion).toBe("desconocida");
  });

  it("evidencia dominada por 1-2 actividades -> baja_independencia", () => {
    const fit = fitBase({ nActividades: 1, fcMediaPonderada: 185 });
    const b = detectarBanderas(fit, 190, 10).find((x) => x.tipo === "baja_independencia");
    expect(b).toBeDefined();
  });
});

describe("votoDivergenciaExterna — nunca cambia el ETP, solo emite un voto", () => {
  it("divergencia menor al umbral crítico no genera voto", () => {
    const voto = votoDivergenciaExterna(360, 365, "garmin_lt", 0.5); // 5 s/km, umbral V1=20
    expect(voto).toBeNull();
  });
  it("divergencia por encima del umbral genera voto direccional correcto", () => {
    // ETP más lento que la fuente externa -> el motor infraestima.
    const voto = votoDivergenciaExterna(380, 350, "race", 0.5);
    expect(voto).not.toBeNull();
    expect(voto!.direccion).toBe("infraestima");
    expect(voto!.fuerza).toBeGreaterThan(0);
    expect(voto!.fuerza).toBeLessThanOrEqual(1);
  });
  it("una carrera pesa más que el LT del reloj (evidencia más fuerte)", () => {
    const votoCarrera = votoDivergenciaExterna(400, 350, "race", 0.5)!;
    const votoReloj = votoDivergenciaExterna(400, 350, "garmin_lt", 0.5)!;
    expect(votoCarrera.fuerza ?? 0).toBeGreaterThan(votoReloj.fuerza ?? 0);
  });
});

describe("votoDivergenciaFCRitmo — salvaguarda: sin LTHR real, no vota", () => {
  it("sin LTHR, nunca emite voto aunque la divergencia de zonas sea grande", () => {
    const voto = votoDivergenciaFCRitmo(2, 5, false, "tempo", 360);
    expect(voto).toBeNull();
  });
  it("con LTHR y divergencia de zona, vota en la dirección correcta", () => {
    // FC real más alta que la esperada -> el ritmo costó más -> el ETP sobreestima.
    const voto = votoDivergenciaFCRitmo(2, 4, true, "tempo", 360);
    expect(voto).not.toBeNull();
    expect(voto!.direccion).toBe("sobreestima");
  });
  it("en cuestas el voto pesa mucho menos (el terreno hace mentir al ritmo)", () => {
    const enLlano = votoDivergenciaFCRitmo(2, 4, true, "tempo", 360)!;
    const enCuesta = votoDivergenciaFCRitmo(2, 4, true, "cuestas", 360)!;
    expect(enCuesta.fuerza ?? 0).toBeLessThan(enLlano.fuerza ?? 0);
  });
});

describe("divergenciaCriticaSegKm — V1 heurística fija (documentado como pendiente de firma)", () => {
  it("hoy es constante 20 s/km sin importar la Prediction Quality", () => {
    expect(divergenciaCriticaSegKm(0.1)).toBe(20);
    expect(divergenciaCriticaSegKm(0.9)).toBe(20);
  });
});
