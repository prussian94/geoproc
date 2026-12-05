FROM python:3.12-slim
# rasterio wheels bundle GDAL but link the system expat library, absent from slim images.
RUN apt-get update && apt-get install -y --no-install-recommends libexpat1 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir "rasterio==1.4.3" "pystac-client==0.8.5" "numpy==2.1.3" "boto3==1.35.81" \
    && python -c "import rasterio; print('rasterio', rasterio.__version__, 'GDAL', rasterio.__gdal_version__)"
ENV GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR \
    CPL_VSIL_CURL_ALLOWED_EXTENSIONS=.tif \
    GDAL_HTTP_MULTIPLEX=YES \
    GDAL_HTTP_MERGE_CONSECUTIVE_RANGES=YES \
    GDAL_HTTP_MAX_RETRY=3 \
    VSI_CACHE=TRUE
COPY ndvi_anomaly.py /app/ndvi_anomaly.py
ENTRYPOINT ["python", "/app/ndvi_anomaly.py"]
