"""Run with python3 bench/http1-compare.py /path/to/jxnode /path/to/node on Mac."""
import itertools
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile

bench = Path(__file__).resolve().parent


def sample(client, engine, mode):
    with subprocess.Popen([engine, bench / "latin1-http.mjs"], stdout=subprocess.PIPE, text=True) as server:
        try:
            url = f"http://127.0.0.1:{int(server.stdout.readline())}/"
            for count in (500, 5000):
                output = subprocess.check_output([client, url, mode, str(count)], text=True)
            rate, connections = output.split()
            return float(rate), int(connections)
        finally:
            server.terminate()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    cases = list(itertools.product(sys.argv[1:], ("close", "reuse")))
    samples = {case: [] for case in cases}
    with tempfile.TemporaryDirectory() as tmp:
        client = Path(tmp) / "http1-client"
        subprocess.run(["cc", "-O2", bench / "http1-client.c", "-lcurl", "-o", client], check=True)
        for i in range(8):
            order = cases[i % 4:] + cases[:i % 4]
            for case in (order if i < 4 else reversed(order)):
                samples[case].append(sample(client, *case))
    for (exe, mode), rows in samples.items():
        rates, connections = zip(*rows)
        print(exe, mode, "median req/s", median(rates), "rates", rates, "connections", connections)
