"""PRUEBA: el flujo de presentismo en Windows con Camoucat nuevo.

Entra, abre el reporte y descarga el Excel. NO carga nada en Supabase, NO
sube pantallazos y NO imprime datos de trabajadores (el repo es público).
"""

import builtins
import datetime as dt
import os
import sys
import types
from pathlib import Path
from zoneinfo import ZoneInfo

from camoucat.sync_api import Camoucat

# scrape.py importa `camoufox.sync_api.Camoufox`: se le entrega Camoucat,
# con la telemetría apagada.
falso = types.ModuleType("camoufox.sync_api")
falso.Camoufox = lambda **kw: Camoucat(telemetry=False, **kw)
sys.modules["camoufox"] = types.ModuleType("camoufox")
sys.modules["camoufox.sync_api"] = falso

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "presentismo-sync" / "src"))
import scrape  # noqa: E402


def sin_datos(*args, **kwargs):
    # Todo lo que sigue a " :: " es la respuesta del portal, con personas.
    builtins.print(" ".join(str(a) for a in args).split(" :: ")[0], **kwargs)


scrape.print = sin_datos

archivo = scrape.scrape_presentismo_export(
    fecha_ff=dt.datetime.now(ZoneInfo("America/Santiago")).date(),
    frax_user=os.environ["FRAX_USER"],
    frax_pass=os.environ["FRAX_PASS"],
    download_dir=Path(os.environ["RUNNER_TEMP"]) / "prueba",
)

from openpyxl import load_workbook  # noqa: E402

libro = load_workbook(archivo, read_only=True)
builtins.print(f"PRUEBA OK: Excel descargado, {sum(1 for _ in libro.active.rows)} filas.")
