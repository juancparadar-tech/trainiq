import { describe, it, expect } from "vitest";
import { CATALOGO, type Paso } from "./catalogo";

/**
 * "Solo deberíamos tener sesiones de carrera, no fuerza" (coach, ago 2026).
 * La plantilla "Fuerza específica" (id "fuerza") era una sesión de gimnasio
 * con `zona` puesta solo de relleno -- se retiró del catálogo (la fuerza de
 * gimnasio vive en las sesiones libres/cruzadas del front, no aquí) y se
 * reemplazó por "Técnica de carrera" (id "tecnica"), sí una sesión de
 * carrera. Este test evita que "fuerza" se reintroduzca sin querer.
 */
describe("El catálogo del motor es solo de sesiones de carrera", () => {
  it("no existe ninguna plantilla de fuerza de gimnasio", () => {
    expect(CATALOGO.find((p) => p.id === "fuerza")).toBeUndefined();
  });

  it("el eje economía tiene al menos una plantilla de carrera real", () => {
    const economia = CATALOGO.filter((p) => p.eje === "economia");
    expect(economia.length).toBeGreaterThan(0);
    expect(economia.some((p) => p.id === "tecnica")).toBe(true);
  });
});

/**
 * Auditoría fisiológica del catálogo (ago 2026): el coach pidió revisar que
 * los entrenos fueran coherentes con lo que dicen sus notas. Se encontró un
 * patrón repetido en tres plantillas: dos bloques principales en la MISMA
 * zona, con una `nota` que promete un ritmo distinto ("muy suave" vs "un
 * punto por encima"), sin ningún dato que respalde esa diferencia -- el
 * motor generaba el MISMO rango de ritmo para los dos (paceDe en
 * motorV3.ts usa solo la zona), así que la gráfica y los pasos mostraban
 * bloques idénticos para lo que debía sentirse distinto.
 *
 * El coach: "el direccionamiento fisiológico es que se trabaje en zona 2,
 * lo que se podría ajustar son los ritmos" — de ahí `Paso.sesgo`
 * ("lento"/"rapido": la mitad lenta o rápida de la banda ±3% de la zona,
 * sin cruzar de zona nunca).
 */
describe("Sesiones de dos bloques en la misma zona con progresión de ritmo", () => {
  const CASOS: Array<{ id: string; lento: number; rapido: number }> = [
    // índice (0-based) de cada bloque PRINCIPAL dentro de construir()
    { id: "larga-negativa", lento: 0, rapido: 1 },
    { id: "larga-progresiva", lento: 0, rapido: 1 },
    { id: "larga-escalonada", lento: 0, rapido: 1 },
    // Ampliación del catálogo (ago 2026): "en tres tercios" reparte la misma
    // idea (misma zona, ritmo distinto por sesgo) en tres bloques en vez de
    // dos -- el del medio se queda sin sesgo (centro de la banda), solo el
    // primero y el último llevan lento/rapido.
    { id: "larga-tercios", lento: 0, rapido: 2 },
  ];

  for (const caso of CASOS) {
    describe(caso.id, () => {
      const plantilla = CATALOGO.find((p) => p.id === caso.id);
      if (!plantilla) throw new Error(`no existe la plantilla ${caso.id}`);
      const principales = (plantilla.construir(120, {} as any) as Paso[])
        .filter((p) => p.tipo === "principal");

      it(`el bloque ${caso.lento} lleva sesgo 'lento' y el ${caso.rapido} 'rapido'`, () => {
        expect(principales[caso.lento].sesgo).toBe("lento");
        expect(principales[caso.rapido].sesgo).toBe("rapido");
      });

      it("los dos bloques con sesgo comparten zona (nunca cruzan de zona)", () => {
        expect(principales[caso.lento].zona).toBe(principales[caso.rapido].zona);
      });
    });
  }

  it("ninguna otra plantilla del catálogo usa sesgo por accidente", () => {
    const idsConSesgo = new Set(CASOS.map((c) => c.id));
    for (const p of CATALOGO) {
      if (idsConSesgo.has(p.id)) continue;
      const pasos = p.construir(60, {} as any) as Paso[];
      for (const paso of pasos) expect(paso.sesgo).toBeUndefined();
    }
  });
});

/**
 * Chequeo estructural general: cualquier plantilla con dos o más bloques
 * PRINCIPALES consecutivos en la MISMA zona debe declarar `sesgo` en al
 * menos uno de ellos, o no llevar `nota` que sugiera un ritmo distinto
 * ("más rápido", "un punto por encima/arriba", etc.) -- si no, es la misma
 * clase de bug que ya se encontró tres veces. Este test evita que se
 * reintroduzca sin querer al agregar una plantilla nueva.
 */
/**
 * "El objetivo de las carreras largas es construir base, con matices de
 * ritmo de carrera" (coach, ago 2026). Antes "progresiva" y "escalonada"
 * dedicaban 25-30% de la sesión a zona 3 -- más un tempo largo que un
 * matiz. Se recortó a 15% (redistribuido a las zonas 2). Este test fija
 * ese techo para que nadie lo vuelva a subir sin querer.
 */
describe("Durabilidad — el tramo en zona 3 es un matiz, no un tercio de la sesión", () => {
  const TECHO_Z3 = 0.20; // 15% objetivo + margen de redondeo

  it.each(["larga-progresiva", "larga-escalonada"])("%s: la zona 3 no pasa de ~15%% de la dosis", (id) => {
    const plantilla = CATALOGO.find((p) => p.id === id);
    if (!plantilla) throw new Error(`no existe la plantilla ${id}`);
    const dosis = 120;
    const pasos = (plantilla.construir(dosis, {} as any) as Paso[]).filter((p) => p.tipo === "principal");
    const minZona3 = pasos.filter((p) => p.zona === 3).reduce((a, p) => a + p.min, 0);
    expect(minZona3 / dosis).toBeLessThanOrEqual(TECHO_Z3);
  });

  it("'larga' y 'larga-negativa' no tienen zona 3 en absoluto", () => {
    for (const id of ["larga", "larga-negativa"]) {
      const plantilla = CATALOGO.find((p) => p.id === id);
      if (!plantilla) throw new Error(`no existe la plantilla ${id}`);
      const pasos = (plantilla.construir(120, {} as any) as Paso[]).filter((p) => p.tipo === "principal");
      expect(pasos.some((p) => p.zona >= 3)).toBe(false);
    }
  });
});

describe("Guardrail: no repetir el bug de 'misma zona, nota de ritmo distinto'", () => {
  const PISTAS_DE_RITMO_DISTINTO = /más rápido|más lento|un punto (por encima|arriba)|apretando|firme/i;
  // Notas que MENCIONAN ritmo pero para negarlo explícitamente ("sin correr
  // más rápido" = a propósito el mismo ritmo, es una sesión de cadencia, no
  // de progresión). Si una plantilla nueva cae aquí por error, el mensaje de
  // abajo explica por qué está en la lista en vez de fallar en silencio.
  const NEGACION_INTENCIONAL = /sin correr más rápido/i;

  it("toda plantilla nueva pasa este chequeo automáticamente", () => {
    for (const p of CATALOGO) {
      const pasos = (p.construir(100, {} as any) as Paso[]).filter((x) => x.tipo === "principal");
      for (let i = 1; i < pasos.length; i++) {
        const a = pasos[i - 1], b = pasos[i];
        if (a.zona !== b.zona) continue;
        if (NEGACION_INTENCIONAL.test(a.nota || "") || NEGACION_INTENCIONAL.test(b.nota || "")) continue;
        const sospechoso = PISTAS_DE_RITMO_DISTINTO.test(b.nota || "") || PISTAS_DE_RITMO_DISTINTO.test(a.nota || "");
        if (sospechoso) {
          expect(a.sesgo || b.sesgo, `${p.id}: bloques ${i - 1}/${i} misma zona con nota de ritmo distinto y sin sesgo`)
            .toBeTruthy();
        }
      }
    }
  });
});
