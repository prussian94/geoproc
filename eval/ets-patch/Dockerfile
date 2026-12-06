# Official OGC ETS image (ets-ogcapi-processes10 1.3, teamengine 6.0.0-RC2), pinned by digest, with ONE change:
# the ETS jar's org/opengis/cite/ogcapiprocesses10/jobs/Jobs*.class recompiled from the 1.3 tag source plus
# Jobs-1.3-geoproc.patch (see README.md). Everything else in the image is byte-identical to the official one.
FROM ogccite/ets-ogcapi-processes10@sha256:8879e2d608e654d1f68aa94a2fd3b9bb1376f400737a2732ed32915a8e5211e8
COPY ets-ogcapi-processes10-1.3.jar /usr/local/tomcat/webapps/teamengine/WEB-INF/lib/ets-ogcapi-processes10-1.3.jar
