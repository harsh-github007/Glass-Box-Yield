"""Import archived DeFiLlama chart responses. Never extend the study beyond its cutoff."""
import csv
import json
import sys
from pathlib import Path
from math import isfinite

POOLS = {
    "tori": "e7fdda30-ce71-5dea-8b3a-dd43de77ce55",
    "onre": "7083d6a5-e3cb-4eeb-8204-f1b735e4ecbb",
    "apyx": "cb6139f9-4a68-4efd-8245-0312a92aee55",
    "unitas": "3e78432a-f58b-46b2-ba69-1b446efc3e21",
    "aegis": "f91b2168-c279-475c-a98a-673220f4fee7",
    "jpeg": "eda98ff9-24b1-53bc-8c9e-9d3ba547b73c",
    "yuzu": "6174b1d6-8212-4964-95bf-ca9c539864ba"
}
ROOT = Path(__file__).resolve().parents[1]


def extract(folder):
    cutoff = json.loads((ROOT/'data/protocols.json').read_text())['captured']
    rows = {}
    for product, pool in POOLS.items():
        source = folder / f'gb-{product}.json'
        history = json.loads(source.read_text())['data']
        for row in sorted(history, key=lambda v: v['timestamp']):
            date = row['timestamp'][:10]
            rate, tvl = row['apy'], row['tvlUsd']
            if date <= cutoff and all(v is not None and isfinite(v) for v in [rate,tvl]) and tvl > 0:
                rows[product,date] = [product, date, rate, tvl, pool]
    with (ROOT/'data/history.csv').open('w', newline='') as f:
        writer = csv.writer(f, lineterminator='\n')
        writer.writerow(['product','date','apy_pct','tvl_usd','pool_id'])
        writer.writerows(rows.values())


if __name__ == '__main__':
    extract(Path(sys.argv[1]))
