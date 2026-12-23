#!/usr/bin/env python3
"""Authoring helper for the Week 3 interim over the Sim Hours author MCP.

Uses the shared swan.py helper (token in /root/.config/swan/token3.json).

Commands:
  python3 author.py status              # project_status (what is green/red)
  python3 author.py validate [dry]      # world_validate over world/world.yaml
  python3 author.py save [dry] [note]   # project_save_package (dry run by default)
  python3 author.py check <scenario>    # project_scenario_check for one scenario
  python3 author.py checks              # status of every queued check
  python3 author.py submit [note]       # project_submit (only when everything is green)
  python3 author.py search <question>   # ask_search (docs, free)
"""
import base64, json, os, sys

sys.path.insert(0, "/root/.config/swan")
import swan  # noqa: E402

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORLD = os.path.join(HERE, "world")


def _b64(path):
    return base64.b64encode(open(path, "rb").read()).decode()


def package_files():
    files = [{"name": "world.yaml", "content_base64": _b64(os.path.join(WORLD, "world.yaml"))}]
    sroot = os.path.join(WORLD, "scenarios")
    for sid in sorted(os.listdir(sroot)):
        for n in ("scenario.yaml", "sealed.yaml", "rubric.yaml"):
            files.append({"name": f"scenarios/{sid}/{n}",
                          "content_base64": _b64(os.path.join(sroot, sid, n))})
    return files


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    if cmd == "status":
        r = swan.call("project_status", {})
    elif cmd == "validate":
        dry = not (len(sys.argv) > 2 and sys.argv[2] == "send")
        r = swan.call("world_validate", {"files": package_files(), "dry_run": dry})
    elif cmd == "save":
        dry = not (len(sys.argv) > 2 and sys.argv[2] == "send")
        note = sys.argv[3] if len(sys.argv) > 3 else "Atlas world 1.0.0 and its five scenarios"
        r = swan.call("project_save_package", {"files": package_files(), "dry_run": dry, "change_note": note})
    elif cmd == "check":
        sid = sys.argv[2]
        r = swan.call("project_scenario_check", {"scenario_id": sid})
    elif cmd == "checks":
        r = swan.call("project_status", {})
        print(json.dumps(r.get("scenarios", r), indent=1)[:6000])
        return
    elif cmd == "submit":
        note = sys.argv[2] if len(sys.argv) > 2 else "Atlas operator world and five failure scenarios"
        r = swan.call("project_submit", {"note": note})
    elif cmd == "search":
        r = swan.call("ask_search", {"q": sys.argv[2]})
    else:
        print(__doc__)
        return
    out = json.dumps(r, indent=1)
    print(out[:12000])


if __name__ == "__main__":
    main()
