package org.geoproc;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.util.Map;

/**
 * FaaS variant of the vessel-density package (RQ2/H1); invoked by the facade's
 * sync path.
 */
public final class VesselDensityHandler {
  private static final ObjectMapper JSON = new ObjectMapper();

  @SuppressWarnings("unchecked")
  public Map<String, Object> handleRequest(Map<String, Object> event) throws Exception {
    String jobId = String.valueOf(event.get("jobId"));
    if (!jobId.matches("[0-9a-f-]{36}")) {
      throw new IllegalArgumentException("jobId must be a UUID");
    }
    String out = "s3://" + System.getenv("RESULTS_BUCKET") + "/jobs/" + jobId;
    ObjectNode summary = VesselDensity.run(JSON.valueToTree(event.get("inputs")), out, "lambda");
    return Map.of(
        "outputs",
        Map.of(
            "density", Map.of("href", out + "/density.geojson", "type", "application/geo+json"),
            "summary", Map.of("href", out + "/summary.json", "type", "application/json")),
        "summary",
        JSON.convertValue(summary, Map.class));
  }
}
