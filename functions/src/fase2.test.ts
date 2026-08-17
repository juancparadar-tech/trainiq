import { describe, it, expect } from "vitest";
import { priorizarEjes, dosisSemana, FilaPrioridad, EPSILON_EMPATE } from "./fase2";

function fila(overrides: Partial<FilaPrioridad>): FilaPrioridad {
  return {
    eje: "base", peso: 0.5, brechaEfectiva: 0, confianza: 0.5, sinReferencia: false,
    ...overrides,
  };
}

describe("priorizarEjes — un eje importante-pero-cumplido no gana a uno importante-y-atrasado", () => {
  it("mismo peso, más brecha -> mayor prioridad", () => {
    const cumplido = fila({ eje: "umbral", peso: 0.75, brechaEfectiva: 0 });
    const atrasado = fila({ eje: "base", peso: 0.75, brechaEfectiva: 0.6 });
    const [primero] = priorizarEjes([cumplido, atrasado]);
    expect(primero.eje).toBe("base");
  });

  it("un eje sin peso en el evento actual no le gana a uno con peso solo por su brecha", () => {
    const sinPeso = fila({ eje: "vo2", peso: 0.05, brechaEfectiva: 1.0 }); // brecha máxima, peso irrisorio
    const conPeso = fila({ eje: "base", peso: 1.0, brechaEfectiva: 0.3 });
    const [primero] = priorizarEjes([sinPeso, conPeso]);
    expect(primero.eje).toBe("base");
  });
});

describe("priorizarEjes — desempate por menor confianza (conocer antes que desarrollar)", () => {
  it("con prioridades prácticamente iguales, gana el eje con menos evidencia", () => {
    const a = fila({ eje: "umbral", peso: 0.5, brechaEfectiva: 0.2, confianza: 0.8 });
    const b = fila({ eje: "vo2", peso: 0.5, brechaEfectiva: 0.2, confianza: 0.3 });
    const [primero] = priorizarEjes([a, b]);
    expect(primero.eje).toBe("vo2");
    expect(primero.razonOrden).toContain("empatada");
  });

  it("una diferencia de prioridad mayor al épsilon de empate NO se decide por confianza", () => {
    const a = fila({ eje: "umbral", peso: 1.0, brechaEfectiva: 0.5, confianza: 0.9 }); // prioridad 1.5
    const b = fila({ eje: "vo2", peso: 0.2, brechaEfectiva: 0.1, confianza: 0.1 });    // prioridad 0.22
    const [primero] = priorizarEjes([a, b]);
    expect(primero.eje).toBe("umbral"); // gana por prioridad real, no por confianza
  });
});

describe("priorizarEjes — ejes sin referencia nunca ganan por su brecha (no tienen)", () => {
  it("sinReferencia cae detrás de un eje con exigencia derivable, aunque tenga peso alto", () => {
    const sinRef = fila({ eje: "economia", peso: 0.9, brechaEfectiva: 0, sinReferencia: true });
    const conRef = fila({ eje: "base", peso: 0.5, brechaEfectiva: 0.4, sinReferencia: false });
    const [primero] = priorizarEjes([sinRef, conRef]);
    expect(primero.eje).toBe("base");
  });
});

describe("dosisSemana — nunca reclama más de FRACCION_MAX_UN_EJE del volumen", () => {
  it("con la prioridad más alta posible, no supera el techo", () => {
    const ganador = priorizarEjes([fila({ eje: "umbral", peso: 1.0, brechaEfectiva: 1.0 })])[0];
    const d = dosisSemana(ganador, 300, 0.8);
    expect(d.minutosObjetivo).toBeLessThanOrEqual(300 * 0.20);
  });

  it("con prioridad baja, la dosis es proporcionalmente menor", () => {
    const bajo = priorizarEjes([fila({ eje: "base", peso: 0.2, brechaEfectiva: 0.1 })])[0];
    const alto = priorizarEjes([fila({ eje: "umbral", peso: 1.0, brechaEfectiva: 0.8 })])[0];
    const dBajo = dosisSemana(bajo, 300, 0.8);
    const dAlto = dosisSemana(alto, 300, 0.8);
    expect(dBajo.minutosObjetivo).toBeLessThan(dAlto.minutosObjetivo);
  });
});

describe("dosisSemana — respeta la escalera de confianza de prescripcion.ts", () => {
  it.each([
    [0.9, "ritmo"],
    [0.6, "ritmo_con_fc"],
    [0.4, "fc_rpe"],
    [0.1, "solo_fc_rpe"],
  ] as const)("confianza %d -> control %s", (conf, esperado) => {
    const ganador = priorizarEjes([fila({ eje: "umbral", peso: 0.7, brechaEfectiva: 0.3 })])[0];
    expect(dosisSemana(ganador, 300, conf).controlPrincipal).toBe(esperado);
  });
});

describe("EPSILON_EMPATE está exportado y es razonable", () => {
  it("es un número positivo pequeño", () => {
    expect(EPSILON_EMPATE).toBeGreaterThan(0);
    expect(EPSILON_EMPATE).toBeLessThan(0.2);
  });
});
