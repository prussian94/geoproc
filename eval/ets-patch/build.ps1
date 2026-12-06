# Builds geoproc/ets-ogcapi-processes10:1.3-geoproc-patch (see README.md). Requires Docker and git.
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$work = Join-Path $env:TEMP 'geoproc-ets-patch'
$official = 'ogccite/ets-ogcapi-processes10@sha256:8879e2d608e654d1f68aa94a2fd3b9bb1376f400737a2732ed32915a8e5211e8'
$jarInImage = '/usr/local/tomcat/webapps/teamengine/WEB-INF/lib'
$classDir = 'org/opengis/cite/ogcapiprocesses10/jobs'

if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Path $work | Out-Null

# 1. Source of the released version + the patch.
git clone -q --branch 1.3 --depth 1 https://github.com/opengeospatial/ets-ogcapi-processes10.git "$work/src"
$commit = git -C "$work/src" rev-parse HEAD
if ($commit -ne '7ec421d9fc23718953c7ab973d3f6cc23b33e76e') { throw "unexpected 1.3 commit $commit" }
git -C "$work/src" apply "$here/Jobs-1.3-geoproc.patch"

# 2. The official image's libraries (compile classpath) and its ETS jar (to be updated).
docker pull -q $official | Out-Null
$cid = docker create $official
try { docker cp "${cid}:$jarInImage" "$work/lib" } finally { docker rm $cid | Out-Null }
Copy-Item "$work/lib/ets-ogcapi-processes10-1.3.jar" "$here/ets-ogcapi-processes10-1.3.jar" -Force

# 3. Recompile Jobs.java only, for the image's Java 17, against the image's own libraries; update the jar.
docker run --rm -v "${work}:/w" -v "${here}:/out" maven:3.9-eclipse-temurin-21 sh -c "
  set -e
  javac -nowarn --release 17 -cp '/w/lib/*' -d /w/classes /w/src/src/main/java/$classDir/Jobs.java
  cd /w/classes && jar uf /out/ets-ogcapi-processes10-1.3.jar $classDir/Jobs*.class
  jar tf /out/ets-ogcapi-processes10-1.3.jar | grep '$classDir/Jobs' "

# 4. Image = official image + updated jar.
docker build -q -t geoproc/ets-ogcapi-processes10:1.3-geoproc-patch $here
Write-Host "built geoproc/ets-ogcapi-processes10:1.3-geoproc-patch (base $official, 1.3 commit $commit)"
