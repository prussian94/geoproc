package org.geoproc;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.Locale;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.GetObjectRequest;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;

/**
 * Vessel-density process package (marine case, thesis 5.3).
 *
 * <p>
 * Contract (Ch. 3.4): INPUT_JSON, OUTPUT_PREFIX, job-scoped AWS env
 * credentials. Aggregates AIS
 * positions (GeoParquet) into a regular grid anchored at (0,0) so any client
 * can reproduce cell ids.
 */
public final class VesselDensity {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final double M_PER_DEG = 111_320.0;

  public static void main(String[] args) throws Exception {
    JsonNode in = JSON.readTree(System.getenv("INPUT_JSON"));
    System.out.println(run(in, System.getenv("OUTPUT_PREFIX"), "fargate"));
  }

  /**
   * Shared by the container entrypoint and the FaaS handler (RQ2: same code on
   * both substrates).
   */
  public static ObjectNode run(JsonNode in, String outputPrefix, String substrate) throws Exception {
    long t0 = System.nanoTime();
    String out = outputPrefix.replaceAll("/+$", "");
    String ais = in.path("ais").asText();
    String start = in.path("start").asText();
    String end = in.path("end").asText();
    String shipType = in.path("shipType").asText("all");
    double cellM = in.path("cellSize").asDouble(1000);

    try (S3Client s3 = S3Client.builder().httpClientBuilder(UrlConnectionHttpClient.builder()).build();
        Connection db = DriverManager.getConnection("jdbc:duckdb:")) {
      try (var st = db.createStatement()) {
        st.execute("SET home_directory='/tmp'"); // Lambda has no writable HOME
      }
      Path local = Path.of("/tmp/ais.parquet");
      Files.deleteIfExists(local);
      String[] src = splitS3(ais);
      s3.getObject(GetObjectRequest.builder().bucket(src[0]).key(src[1]).build(), local);
      long tData = System.nanoTime();

      boolean anyType = shipType.isBlank() || shipType.equalsIgnoreCase("all");
      String filter = "ts >= CAST(? AS TIMESTAMP) AND ts < CAST(? AS TIMESTAMP)"
          + (anyType ? "" : " AND lower(ship_type) = lower(?)");

      double midLat;
      long rowsScanned;
      try (PreparedStatement ps = db.prepareStatement(
          "SELECT (min(lat)+max(lat))/2, count(*) FROM read_parquet('/tmp/ais.parquet') WHERE "
              + filter)) {
        bind(ps, start, end, anyType ? null : shipType);
        try (ResultSet rs = ps.executeQuery()) {
          rs.next();
          midLat = rs.getDouble(1);
          rowsScanned = rs.getLong(2);
        }
      }
      if (rowsScanned == 0)
        throw new IllegalArgumentException("no AIS positions match the filter");

      double dLat = cellM / M_PER_DEG;
      double dLon = cellM / (M_PER_DEG * Math.cos(Math.toRadians(midLat)));

      StringBuilder fc = new StringBuilder("{\"type\":\"FeatureCollection\",\"features\":[");
      long cells = 0, total = 0, maxValue = 0;
      String sql = "SELECT CAST(floor(lon/?) AS BIGINT) ix, CAST(floor(lat/?) AS BIGINT) iy, count(*) n,"
          + " count(DISTINCT mmsi) v FROM read_parquet('/tmp/ais.parquet') WHERE "
          + filter
          + " GROUP BY 1,2 ORDER BY 1,2";
      try (PreparedStatement ps = db.prepareStatement(sql)) {
        ps.setDouble(1, dLon);
        ps.setDouble(2, dLat);
        ps.setString(3, start);
        ps.setString(4, end);
        if (!anyType)
          ps.setString(5, shipType);
        try (ResultSet rs = ps.executeQuery()) {
          while (rs.next()) {
            long ix = rs.getLong(1), iy = rs.getLong(2), n = rs.getLong(3), v = rs.getLong(4);
            double x0 = ix * dLon, y0 = iy * dLat, x1 = x0 + dLon, y1 = y0 + dLat;
            if (cells++ > 0)
              fc.append(',');
            fc.append(
                String.format(
                    Locale.ROOT,
                    "{\"type\":\"Feature\",\"properties\":{\"ix\":%d,\"iy\":%d,\"value\":%d,\"vessels\":%d},"
                        + "\"geometry\":{\"type\":\"Polygon\",\"coordinates\":[[[%.6f,%.6f],[%.6f,%.6f],"
                        + "[%.6f,%.6f],[%.6f,%.6f],[%.6f,%.6f]]]}}",
                    ix, iy, n, v, x0, y0, x1, y0, x1, y1, x0, y1, x0, y0));
            total += n;
            maxValue = Math.max(maxValue, n);
          }
        }
      }
      fc.append("]}");
      long tComp = System.nanoTime();

      String[] dst = splitS3(out);
      put(s3, dst[0], dst[1] + "/density.geojson", fc.toString(), "application/geo+json");

      ObjectNode summary = JSON.createObjectNode();
      summary.put("process", "vessel-density");
      summary.put("runtime", "Java " + Runtime.version().feature() + " + DuckDB");
      summary.put("substrate", substrate);
      summary.put("start", start).put("end", end).put("shipType", anyType ? "all" : shipType);
      summary.put("cellSizeM", cellM).put("gridDegLon", dLon).put("gridDegLat", dLat).put("midLat", midLat);
      summary.put("positions", total).put("cells", cells).put("maxValue", maxValue);
      ObjectNode timing = summary.putObject("timingS");
      timing.put("dataRead", (tData - t0) / 1e9).put("compute", (tComp - tData) / 1e9);
      timing.put("total", (System.nanoTime() - t0) / 1e9);
      put(s3, dst[0], dst[1] + "/summary.json", summary.toPrettyString(), "application/json");
      return summary;
    }
  }

  private static void bind(PreparedStatement ps, String start, String end, String type) throws Exception {
    ps.setString(1, start);
    ps.setString(2, end);
    if (type != null)
      ps.setString(3, type);
  }

  private static void put(S3Client s3, String bucket, String key, String body, String type) {
    s3.putObject(
        PutObjectRequest.builder().bucket(bucket).key(key).contentType(type).build(),
        RequestBody.fromString(body));
  }

  private static String[] splitS3(String uri) {
    String p = uri.replaceFirst("^s3://", "");
    int i = p.indexOf('/');
    return new String[] { p.substring(0, i), p.substring(i + 1) };
  }
}
