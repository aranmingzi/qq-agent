import sys, io, json
import fsspec, pyarrow.parquet as pq
import pyarrow as pa

BASE = "https://hf-mirror.com/datasets/simon3000/starrail-voice/resolve/main"
fs = fsspec.filesystem("http")

def scan(idx):
    url = f"{BASE}/data/train-{idx:05d}-of-00047.parquet"
    try:
        with fs.open(url, "rb") as f:
            pf = pq.ParquetFile(f)
            t = pf.read(columns=["speaker"])
            col = t.column("speaker").to_pylist()
    except Exception as e:
        print(json.dumps({"file": idx, "error": str(e)}, ensure_ascii=False), flush=True)
        return
    cnt = {}
    for s in col:
        cnt[s] = cnt.get(s, 0) + 1
    print(json.dumps({"file": idx, "rows": len(col), "speakers": cnt}, ensure_ascii=False), flush=True)

if __name__ == "__main__":
    lo = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    hi = int(sys.argv[2]) if len(sys.argv) > 2 else 47
    for i in range(lo, hi):
        scan(i)
