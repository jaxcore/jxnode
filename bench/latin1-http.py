"""Compare local JXNode executables using the same close-per-request HTTP workload."""
import http.client
from pathlib import Path
import re
import statistics
import subprocess
import sys

server_script = Path(__file__).with_suffix(".mjs")


def measure(executable):
    with subprocess.Popen([executable, server_script], stdout=subprocess.PIPE, text=True) as server:
        try:
            port = int(server.stdout.readline())
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/", headers={"Connection": "close"})
            response = conn.getresponse()
            assert response.status == 200 and response.read() == b"Hello World\n"
            conn.close()
            for requests in (500, 5000):
                result = subprocess.check_output(
                    ["ab", "-q", "-n", str(requests), "-c", "16", f"http://127.0.0.1:{port}/"], text=True)
                if not re.search(r"Failed requests:\s+0\b", result) or "Non-2xx responses:" in result:
                    raise ValueError(result)
            return float(re.search(r"Requests per second:\s+([\d.]+)", result)[1])
        finally:
            server.terminate()


if __name__ == "__main__":
    executables = sys.argv[1:]
    if not executables:
        sys.exit("Supply one or more JXNode executable paths")
    rates = {exe: [] for exe in executables}
    for i in range(7):
        for exe in (executables if i % 2 == 0 else reversed(executables)):
            rates[exe].append(measure(exe))
    for exe, values in rates.items():
        print(exe, values, "median", statistics.median(values))
