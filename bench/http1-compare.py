"""Compare HTTP/1.1 close and reuse on two local engines or a running board."""
import argparse
import itertools
from pathlib import Path
from statistics import median
import subprocess
import tempfile
from urllib.parse import urlsplit

bench = Path(__file__).resolve().parent


def measure(client, url, mode):
    for count in (500, 5000):
        output = subprocess.check_output([client, url, mode, str(count)], text=True)
    rate, connections = output.split()
    return float(rate), int(connections)


def local_sample(client, engine, mode):
    with subprocess.Popen([engine, bench / "latin1-http.mjs"], stdout=subprocess.PIPE, text=True) as server:
        try:
            url = f"http://127.0.0.1:{int(server.stdout.readline())}/"
            return measure(client, url, mode)
        finally:
            server.terminate()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", help="HTTP root URL printed by the S31 firmware")
    parser.add_argument("engines", nargs="*")
    args = parser.parse_args()
    if args.url:
        url = urlsplit(args.url)
        if (args.engines or url.scheme != "http" or not url.hostname or
                url.path not in ("", "/") or url.query or url.fragment):
            parser.error("supply a single http://host:port/ endpoint")
        targets = [args.url]
        sample = measure
    else:
        if len(args.engines) != 2:
            parser.error("supply two local executable paths or --url")
        targets = args.engines
        sample = local_sample
    cases = list(itertools.product(targets, ("close", "reuse")))
    samples = {case: [] for case in cases}
    with tempfile.TemporaryDirectory() as tmp:
        client = Path(tmp) / "http1-client"
        subprocess.run(["cc", "-O2", bench / "http1-client.c", "-lcurl", "-o", client], check=True)
        for i in range(8):
            offset = i % len(cases)
            order = cases[offset:] + cases[:offset]
            for case in (order if i < 4 else reversed(order)):
                samples[case].append(sample(client, *case))
    for (exe, mode), rows in samples.items():
        rates, connections = zip(*rows)
        print(exe, mode, "median req/s", median(rates), "rates", rates, "connections", connections)
