FROM ghcr.io/osgeo/gdal:ubuntu-small-3.9.3
# Fail the build early if the image lacks the Python bindings the entrypoint needs.
RUN python3 -c "from osgeo import gdal, osr; print('GDAL', gdal.__version__)"
ENV GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR \
    CPL_VSIL_USE_TEMP_FILE_FOR_RANDOM_WRITE=YES \
    GDAL_HTTP_MAX_RETRY=3
COPY viewshed.py /app/viewshed.py
ENTRYPOINT ["python3", "/app/viewshed.py"]
