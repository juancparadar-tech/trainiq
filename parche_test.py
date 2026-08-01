import re, shutil, sys
from pathlib import Path
RAIZ = Path.home()/"runthreshold-app"
TEST = RAIZ/"functions/src/testPrescrito.ts"
INDEX = RAIZ/"functions/src/index.ts"
BLOQUE = '''  if (ctx.ctl < CTL_MIN_SEGURIDAD) {
    const falta = Math.round((CTL_MIN_SEGURIDAD - ctx.ctl) * 10) / 10;
    return {
      agendar: false, duracionMin: duracion, motivoNo: "base_insuficiente",
      ctlActual: Math.round(ctx.ctl * 10) / 10,
      ctlRequerido: CTL_MIN_SEGURIDAD,
      explicacion: falta <= 1
        ? `Estas a ${falta} puntos de base de poder hacer el test con seguridad. ` +
          `Sigue con tu plan esta semana y lo desbloquearas en pocos dias.`
        : `Tu base aerobica todavia es baja para un esfuerzo maximo de 30 minutos: ` +
          `el resultado no seria representativo. Construye volumen unas semanas y quedara disponible.`,
      confianzaProyectada: 0.85,
    };
  }
'''
def fallo(m): print("  x "+m); sys.exit(1)
if not TEST.exists(): fallo("no existe "+str(TEST))
src = TEST.read_text(encoding="utf-8")
shutil.copy(TEST, str(TEST)+".bak")
if '| "base_insuficiente"' in src:
    print("  . el tipo ya lo tiene")
else:
    src = src.replace('  | "readiness_insuficiente"', '  | "readiness_insuficiente"\n  | "base_insuficiente"', 1)
    print("  ok tipo ampliado")
if "ctlActual?" in src:
    print("  . DecisionTest ya tiene ctlActual")
else:
    a = "  /** Confianza proyectada si ejecuta el test bien. */"
    if a not in src: fallo("no encontre el ancla de confianzaProyectada")
    src = src.replace(a, "  ctlActual?: number;\n  ctlRequerido?: number;\n"+a, 1)
    print("  ok campos anadidos")
if "const falta =" in src:
    print("  . el bloque de CTL ya esta parcheado")
else:
    m = re.search(r"[ \t]*if \(ctx\.ctl < CTL_MIN_SEGURIDAD\) \{", src)
    if not m: fallo("no encontre el if de CTL_MIN_SEGURIDAD")
    ini = m.start(); i = src.index("{", m.start()); prof = 0
    while i < len(src):
        if src[i] == "{": prof += 1
        elif src[i] == "}":
            prof -= 1
            if prof == 0: break
        i += 1
    if prof != 0: fallo("el bloque no cierra bien")
    fin = src.index("\n", i)+1
    src = src[:ini]+BLOQUE+src[fin:]
    print("  ok bloque de CTL reemplazado")
TEST.write_text(src, encoding="utf-8")
if INDEX.exists():
    s2 = INDEX.read_text(encoding="utf-8")
    if "trainiqia.web.app" in s2:
        shutil.copy(INDEX, str(INDEX)+".bak")
        n = s2.count("trainiqia.web.app")
        INDEX.write_text(s2.replace("trainiqia.web.app","runthreshold.web.app"), encoding="utf-8")
        print("  ok redirect de Strava corregido ("+str(n)+")")
    else:
        print("  . redirect ya apunta al dominio nuevo")
print("\nListo. Copias en *.ts.bak")
