FROM ghcr.io/osgeo/gdal:ubuntu-small-3.9.3
# Ubuntu security updates on top of the pinned GDAL image: the 2024 base layers carried 85 CRITICAL CVEs
# (curl, OpenSSL, Pillow, Python, glibc, ...) that the DRU scan gate rejects. GDAL itself stays 3.9.3.
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
# Fail the build early if the image lacks the Python bindings the entrypoint needs.
RUN python3 -c "from osgeo import gdal, osr; print('GDAL', gdal.__version__)"
ENV GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR \
    CPL_VSIL_USE_TEMP_FILE_FOR_RANDOM_WRITE=YES \
    GDAL_HTTP_MAX_RETRY=3
COPY viewshed.py /app/viewshed.py
ENTRYPOINT ["python3", "/app/viewshed.py"]
