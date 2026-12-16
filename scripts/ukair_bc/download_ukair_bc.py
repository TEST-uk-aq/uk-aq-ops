
import csv
import io
import urllib.request
from pathlib import Path
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor

YEAR = 2026
CUTOFF = datetime(2026, 12, 11).date()

STATIONS = [
    "GLAZ", "LB", "BEL2", "NEWC", "CARD",
    "KC1", "MY1", "BAR3", "WFEN", "OSY",
    "ACTH", "2634", "BALM", "HORE", "100",
    "TED2", "GLKP", "GHSR", "CHBO", "BIRR",
    "BMLD", "HP1", "BLAP", "DESB", "SHUN",
    "BRAS", "CAMK"
]

POLLUTANTS = ["BC", "U_Violet"]

BASE_URL = (
    "https://uk-air.defra.gov.uk/"
    "datastore/data_files/site_pol_data"
)

OUTPUT = Path.home() / "Downloads" / (
    "UK-AIR-BC-" + datetime.now().strftime("%Y%m%d-%H%M%S")
)
OUTPUT.mkdir(parents=True, exist_ok=True)


def parse_date(value):
    for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(value.strip(), fmt).date()
        except ValueError:
            pass
    return None


def download(task):
    station, pollutant = task
    filename = f"{station}_{pollutant}_{YEAR}.csv"
    url = f"{BASE_URL}/{filename}"

    result = {
        "station": station,
        "pollutant": pollutant,
        "latest_date": "",
        "measurements_after_cutoff": 0,
        "bytes": 0,
        "status": ""
    }

    try:
        request = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0",
                "Cache-Control": "no-cache"
            }
        )

        with urllib.request.urlopen(request, timeout=60) as response:
            data = response.read()

        content = data.decode("utf-8-sig", errors="replace")

        if content.lstrip().startswith("<"):
            raise ValueError("Received HTML/XML instead of CSV")

        (OUTPUT / filename).write_bytes(data)
        result["bytes"] = len(data)

        latest = None
        count = 0

        for row in csv.reader(io.StringIO(content)):
            if len(row) < 3:
                continue

            date = parse_date(row[0])
            if date is None:
                continue

            try:
                value = float(row[2].strip())
                if not (-999 < value < float("inf")):
                    continue
            except ValueError:
                continue

            if latest is None or date > latest:
                latest = date

            if date > CUTOFF:
                count += 1

        result["latest_date"] = str(latest or "")
        result["measurements_after_cutoff"] = count

        if count:
            result["status"] = "NEW DATA"
        elif latest:
            result["status"] = "NO NEW DATA"
        else:
            result["status"] = "NO MEASUREMENTS PARSED"

    except Exception as exc:
        result["status"] = f"ERROR: {exc}"

    print(
        f"{station:6} {pollutant:10} "
        f"{result['latest_date']:12} "
        f"New rows: {result['measurements_after_cutoff']:5} "
        f"{result['status']}",
        flush=True
    )

    return result


tasks = [
    (station, pollutant)
    for station in STATIONS
    for pollutant in POLLUTANTS
]

print(f"Downloading {len(tasks)} files...\n")

with ThreadPoolExecutor(max_workers=4) as executor:
    results = list(executor.map(download, tasks))

summary = OUTPUT / "summary.csv"

with summary.open("w", newline="") as file:
    writer = csv.DictWriter(file, fieldnames=results[0].keys())
    writer.writeheader()
    writer.writerows(results)

print("\n--- SUMMARY ---")
print(f"Files requested: {len(tasks)}")
print(f"Files downloaded: {sum(r['bytes'] > 0 for r in results)}")
print(f"Files with new data: {sum(r['status'] == 'NEW DATA' for r in results)}")
print(f"Files saved to: {OUTPUT}")
print(f"Summary: {summary}")
