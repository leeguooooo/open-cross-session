"""Run only on an ephemeral Actions runner. No real Lark account or messages."""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile
import time
import urllib.request

assert os.environ.get("GITHUB_ACTIONS") == "true"
win = os.name == "nt"
suffix = ".exe" if win else ""
installer = "install.ps1" if win else "install.sh"
repo = "leeguooooo/open-cross-session"
companion = "leeguooooo/shikigami"
base = Path(tempfile.mkdtemp(prefix="ocs-acceptance-"))
print("Native runner", platform.system(), platform.machine(), flush=True)


def latest(project):
    with urllib.request.urlopen("https://api.github.com/repos/" + project + "/releases/latest", timeout=30) as r:
        release = json.load(r)
    assert not release["draft"] and not release["prerelease"]
    return release["tag_name"][1:]


def download(project, filename):
    target = base / (project.split("/")[-1] + "-" + filename)
    urllib.request.urlretrieve(f"https://raw.githubusercontent.com/{project}/main/{filename}", target)
    return target


current = latest(repo)
version = latest(companion)
ocs_script = download(repo, installer)
shiki_script = download(companion, installer)
print("Public versions", current, version, flush=True)


def exercise(upgrade):
    root = base / ("upgrade" if upgrade else "new")
    where = root / "local bin"
    where.mkdir(parents=True)
    ocs = where / ("ocs" + suffix)
    shiki = where / ("shikigami" + suffix)
    env = dict(os.environ, HOME=str(root), USERPROFILE=str(root),
               OCS_HOME=str(root / ".ocs"), SHIKIGAMI_HOME=str(root / ".shikigami"),
               OCS_INSTALL_DIR=str(where), SHIKIGAMI_INSTALL_DIR=str(where),
               OCS_INSTALL_SKILLS="0", OCS_NO_UPDATE_CHECK="1", SHIKIGAMI_NO_UPDATE_CHECK="1",
               PATH=str(where) + os.pathsep + os.environ["PATH"])

    def run(*args, **values):
        result = subprocess.run(args, env={**env, **values}, stdout=subprocess.PIPE, text=True, timeout=240)
        print(result.stdout[:900], flush=True)
        result.check_returncode()
        return result.stdout.strip()

    def install(script, **config):
        if win:
            run("powershell.exe", "-NoProfile", "-NonInteractive", "-File", str(script), **config)
        else:
            run("sh", str(script), **config)

    if not upgrade:
        install(ocs_script)
        assert not shiki.exists(), "Fresh OCS should not install a companion"
        install(shiki_script)
    else:
        if os.environ["RUNNER_OS"] == "Linux" and os.environ["RUNNER_ARCH"] == "ARM64":
            shutil.copy2("old-source/ocs", ocs)
        else:
            install(ocs_script, OCS_VERSION="v0.9.26")
        assert run(ocs, "version") == "ocs 0.9.26"
        state = root / ".ocs/lark/state.json"
        state.parent.mkdir(parents=True, exist_ok=True)
        now = int(time.time() * 1000)
        state.write_text(json.dumps(dict(v=1, watches=[{
            "id": "om_watch0001", "chat": "oc_chat0001", "as": "user", "owner": "claude-12345678",
            "created": now, "expires": now+86400000, "thread": None, "position": 10,
            "chatWide": False, "replies": [], "p2p": False}],
            chats={"user:oc_chat0001": 11}, polled={}, threads={}, handled=["om_seen0001"],
            inflight=[], attempts={}, authNotified=0, parked={}, party={
                "members": [{"chat":"oc_chat0001","owner":"claude-12345678","joined":now,
                             "active":now,"keep":True,"tenant":None}], "cursors":{"oc_chat0001":11}})))
        before = state.read_bytes()
        run(ocs, "upgrade")
        assert before == state.read_bytes(), "Migration modified user data"
        assert json.loads(run(ocs, "lark", "list", "--json"))[0]["id"] == "om_watch0001"
        assert json.loads(run(ocs, "lark", "party", "list", "--json"))["members"][0]["owner"] == "claude-12345678"
        print("PASS automatic migration, ownership, watch, cursor and old CLI forwarding")
    assert run(ocs, "version") == "ocs " + current
    assert run(shiki, "--version") == "shikigami " + version
    assert json.loads(run(shiki, "lark", "oncall", "status"))["coverage"]["mode"] == "standby"
    assert "Shikigami cover all" in run(shiki, "lark", "oncall", "help")
    print("PASS", root.name)
    return [hashlib.sha256(path.read_bytes()).hexdigest() for path in (ocs,shiki)]


assert exercise(False) == exercise(True), "Installed builds differ"
print("PASS identical clean install and upgrade binaries")
