"""Summarize the OGC ETS (TEAM Engine) TestNG results per test and failure reason."""
import json
import re
import sys
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path

src = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).parent / "results" / "compliance-ets-testng.xml")
root = ET.parse(src).getroot()
rows = []
for cls in root.iter("class"):
    for m in cls.iter("test-method"):
        if m.get("is-config") == "true":
            continue
        msg = m.find("exception/message")
        text = re.sub(r"\s+", " ", (msg.text or "").strip())[:220] if msg is not None else ""
        rows.append({"class": cls.get("name").split(".")[-1], "test": m.get("name"), "status": m.get("status"),
                     "message": text})
print(Counter(r["status"] for r in rows))
for r in rows:
    if r["status"] != "PASS":
        print(f"{r['status']:5} {r['class']}.{r['test']}: {r['message']}")
(src.with_suffix(".summary.json")).write_text(json.dumps(rows, indent=2))
