"""QGIS as an OGC API - Processes client (thesis Figure 4.2), run with QGIS's own Python:

  & "C:\\Program Files\\QGIS 3.44.16\\bin\\python-qgis-ltr.bat" eval\\qgis_client_demo.py

Uses only QGIS APIs: the HTTP exchange goes through QGIS's network stack (QgsBlockingNetworkRequest);
results are loaded as ordinary QGIS layers (COG via /vsicurl/, GeoJSON) and rendered over OpenStreetMap.
QGIS has no built-in OGC API - Processes client, so the protocol steps are this short script.
Needs GEOPROC_API and GEOPROC_TOKEN in the environment (scripts/qgis-demo.ps1 sets them).
"""
import json
import os
import sys
import time
from pathlib import Path

from qgis.core import (QgsApplication, QgsBlockingNetworkRequest, QgsColorRampShader, QgsCoordinateReferenceSystem,
                       QgsCoordinateTransform, QgsGraduatedSymbolRenderer, QgsMapRendererParallelJob, QgsMapSettings,
                       QgsPalettedRasterRenderer, QgsProject, QgsRasterLayer, QgsVectorLayer, QgsClassificationQuantile,
                       QgsGradientColorRamp, QgsRectangle, QgsRasterShader, QgsSingleBandPseudoColorRenderer,
                       QgsFillSymbol, QgsSingleSymbolRenderer)
from qgis.PyQt.QtCore import QByteArray, QSize, QUrl
from qgis.PyQt.QtGui import QColor
from qgis.PyQt.QtNetwork import QNetworkRequest

API = os.environ["GEOPROC_API"].rstrip("/")
TOKEN = os.environ["GEOPROC_TOKEN"]
OUT = Path(__file__).resolve().parent / "results" / "qgis"
OUT.mkdir(parents=True, exist_ok=True)
LOG = []

qgs = QgsApplication([], False)
qgs.initQgis()


def http(method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    req = QNetworkRequest(QUrl(path if path.startswith("http") else API + path))
    req.setRawHeader(b"Authorization", f"Bearer {TOKEN}".encode())
    req.setRawHeader(b"Accept", b"application/json")
    br = QgsBlockingNetworkRequest()
    if method == "GET":
        err = br.get(req, forceRefresh=True)
    else:
        req.setHeader(QNetworkRequest.ContentTypeHeader, "application/json")
        err = br.post(req, QByteArray(json.dumps(body).encode()))
    reply = br.reply()
    status = reply.attribute(QNetworkRequest.HttpStatusCodeAttribute)
    text = bytes(reply.content()).decode(errors="replace")
    LOG.append({"method": method, "path": path.replace(API, ""), "status": status, "error": err})
    return status, (json.loads(text) if text.strip().startswith(("{", "[")) else {"raw": text[:200]})


def run(process: str, inputs: dict) -> dict:
    status, job = http("POST", f"/processes/{process}/execution", {"inputs": inputs})
    assert status == 201, (status, job)
    jid = job["jobID"]
    for _ in range(90):
        time.sleep(5)
        _, job = http("GET", f"/jobs/{jid}")
        if job["status"] in ("successful", "failed", "dismissed"):
            break
    assert job["status"] == "successful", job  # 90 x 5 s = 7.5 min budget (ndvi default ~70 s in E1)
    return http("GET", f"/jobs/{jid}/results")[1]


def basemap() -> QgsRasterLayer:
    return QgsRasterLayer("type=xyz&url=https://tile.openstreetmap.org/{z}/{x}/{y}.png&zmax=19&zmin=0",
                          "OpenStreetMap", "wms")


def render(layers: list, extent_layer, name: str) -> None:
    ms = QgsMapSettings()
    ms.setLayers(layers)
    ms.setDestinationCrs(QgsCoordinateReferenceSystem("EPSG:3857"))
    xf = QgsCoordinateTransform(extent_layer.crs(), ms.destinationCrs(), QgsProject.instance())
    ext = xf.transformBoundingBox(extent_layer.extent())
    ext.scale(1.1)
    ms.setExtent(ext)
    ms.setOutputSize(QSize(1600, 1200))
    ms.setBackgroundColor(QColor("white"))
    job = QgsMapRendererParallelJob(ms)
    job.start()
    job.waitForFinished()
    job.renderedImage().save(str(OUT / f"{name}.png"))


def main() -> None:
    # 1. Discover: process list + description, as any OGC client would.
    _, plist = http("GET", "/processes")
    _, desc = http("GET", "/processes/viewshed")
    (OUT / "process-list.json").write_text(json.dumps([p["id"] for p in plist["processes"]], indent=2))
    (OUT / "viewshed-description.json").write_text(json.dumps(desc, indent=2))

    project = QgsProject.instance()
    osm = basemap()
    project.addMapLayer(osm)

    # 2. Execute viewshed from the process default observer (Kocadere valley, DEM 71.2 m; mislabelled
    #    "Chunuk Bair" until 2026-12-06) and load the COG result.
    res = run("viewshed", {"observerLon": 26.3236, "observerLat": 40.2342, "radius": 10000})
    vs = QgsRasterLayer(f"/vsicurl/{res['viewshed']['href']}", "viewshed (geoproc-cloud)", "gdal")
    assert vs.isValid(), "viewshed COG not loadable"
    classes = [QgsPalettedRasterRenderer.Class(255, QColor(255, 140, 0, 190), "visible"),
               QgsPalettedRasterRenderer.Class(0, QColor(30, 40, 110, 110), "not visible"),
               QgsPalettedRasterRenderer.Class(1, QColor(0, 0, 0, 0), "out of range")]
    vs.setRenderer(QgsPalettedRasterRenderer(vs.dataProvider(), 1, classes))
    project.addMapLayer(vs)
    render([vs, osm], vs, "fig-4-2-qgis-viewshed")

    # 3. Execute vessel-density and load the GeoJSON grid (quantile choropleth).
    res = run("vessel-density", {})
    vd = QgsVectorLayer(res["density"]["href"], "vessel density (geoproc-cloud)", "ogr")
    assert vd.isValid(), "density GeoJSON not loadable"
    r = QgsGraduatedSymbolRenderer("value")
    r.setClassificationMethod(QgsClassificationQuantile())
    r.updateClasses(vd, 7)
    r.updateColorRamp(QgsGradientColorRamp(QColor(255, 255, 204), QColor(189, 0, 38)))
    vd.setRenderer(r)
    vd.setOpacity(0.8)
    project.addMapLayer(vd)
    render([vd, osm], vd, "fig-4-2-qgis-vessel-density")

    # 4. Execute ndvi-anomaly (Sentinel-2 L2A via STAC, defaults: Cumra) and load the anomaly COG (diverging ramp)
    #    with the vigor-loss polygons on top.
    res = run("ndvi-anomaly", {})
    an = QgsRasterLayer(f"/vsicurl/{res['anomaly']['href']}", "NDVI anomaly (geoproc-cloud)", "gdal")
    assert an.isValid(), "anomaly COG not loadable"
    shader = QgsColorRampShader(-0.6, 0.6)
    shader.setColorRampType(QgsColorRampShader.Interpolated)
    shader.setColorRampItemList([QgsColorRampShader.ColorRampItem(-0.6, QColor(140, 81, 10), "-0.6 (loss)"),
                                 QgsColorRampShader.ColorRampItem(0.0, QColor(245, 245, 245), "0"),
                                 QgsColorRampShader.ColorRampItem(0.6, QColor(1, 102, 94), "+0.6 (gain)")])
    raster_shader = QgsRasterShader()
    raster_shader.setRasterShaderFunction(shader)
    an.setRenderer(QgsSingleBandPseudoColorRenderer(an.dataProvider(), 1, raster_shader))
    an.setOpacity(0.85)
    ex = QgsVectorLayer(res["exceedance"]["href"], "vigor-loss polygons (geoproc-cloud)", "ogr")
    assert ex.isValid(), "exceedance GeoJSON not loadable"
    ex.setRenderer(QgsSingleSymbolRenderer(QgsFillSymbol.createSimple(
        {"color": "0,0,0,0", "outline_color": "200,0,0", "outline_width": "0.5"})))
    project.addMapLayer(an)
    project.addMapLayer(ex)
    render([ex, an, osm], an, "fig-4-2-qgis-ndvi-anomaly")

    project.write(str(OUT / "geoproc-results.qgz"))
    (OUT / "http-log.json").write_text(json.dumps(LOG, indent=2))
    print(json.dumps({"requests": len(LOG), "processes": len(plist["processes"]), "out": str(OUT)}))


try:
    main()
finally:
    qgs.exitQgis()
