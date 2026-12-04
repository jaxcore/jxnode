"""Exercise the opt-in Jaxcore File API through the desktop executable."""
from pathlib import Path
import subprocess
import sys
import tempfile


def run(*args):
    return subprocess.run([sys.argv[1], *args], text=True, capture_output=True)


with tempfile.TemporaryDirectory() as tmp:
    parent = Path(tmp).resolve()
    root = parent / "app"
    root.mkdir()
    (root / "link").symlink_to(parent)
    assert run("-e", "console.log(typeof globalThis.jaxcore)").stdout.strip() == "undefined"
    assert run("--jaxcore-file-root").returncode != 0
    assert run("--jaxcore-file-root", parent / "missing", "-e", "0").returncode != 0
    result = run("--jaxcore-file-root", root, "-e", """
      (async () => {
        const f = jaxcore.file;
        function check(ok) { if (!ok) throw Error('file API assertion failed'); }
        await f.mkdir('settings');
        await f.writeText('settings/message', 'hello');
        check(await f.readText('settings/message') === 'hello');
        await f.rename('settings/message', 'message');
        check((await f.stat('message')).size === 5);
        check((await f.list('.')).includes('message'));
        await f.remove('settings');
        const bytes = Uint8Array.of(0, 255);
        const pending = f.writeBytes('data', bytes);
        bytes.fill(0);
        await pending;
        check((await f.readBytes('data'))[1] === 255);
        for (const path of ['../outside', 'link/outside']) {
          try { await f.writeText(path, 'escaped'); }
          catch (e) { if (e.code === 'FILE_PERMISSION_DENIED') continue; throw e; }
          throw Error('unexpected write at ' + path);
        }
        console.log('passed');
      })().catch(e => { console.error(e); process.exitCode = 1; });
    """)
    assert result.returncode == 0 and result.stdout.strip() == "passed", result
    assert (root / "message").read_text() == "hello"
    assert (root / "data").read_bytes() == bytes([0, 255])
    assert not (root / "settings").exists()
    assert not (parent / "outside").exists()
