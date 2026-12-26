#!/usr/bin/env python3
"""Emits the five Atlas scenarios as scenario.public.v3 / scenario.sealed.v3.

Reuses the scenario content (beats, personas, evidence, actions, sealed, rubric)
from build_scenarios.py and wraps it in the v3 envelope: world_ref with the
saved world's hash, instruction_md instead of the old brief, the v3 persona and
evidence field shapes, and grading/licence/seed blocks. Resolved pins
(layout, report_profile, axis_set, execution_pins) are filled afterwards by the
engine's scenario_prepare_pins."""
import copy, json, os, re, shutil, sys, yaml

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from build_scenarios import SCENARIOS  # noqa: E402

OUT = os.path.join(HERE, "world", "scenarios")
# The world the five scenarios were admitted on. Sim Hours computes the hash; it is copied from ADMISSION.md.
WORLD_REF = {
    "id": "software/endashawdemsis-atlas-operator",
    "version": "2.2.0",
    "world_hash": "sha256:994c62f2602286b0f1cdb305d5be205d6fcf245446c6e4eed7ee1871eda5ac24",
}
CLOCK = "2027-01-04T09:00:00Z"

def v3_personas(personas):
    out = []
    for p in personas:
        p = copy.deepcopy(p)
        for f in p.get("facts", []):
            f.setdefault("requires_evidence_ids", [])
            f.setdefault("phrasings", [])
        card = p.get("card", {})
        card.setdefault("saw", [])
        for saw in card.get("saw", []):
            saw.setdefault("about", [])
            saw.setdefault("phrasings", [])
        card.setdefault("knows", [])
        card.setdefault("normal", [])
        card.setdefault("relationships", [])
        card.setdefault("public", ["background", "responsibilities", "relationships", "tone"])
        p["card"] = card
        p["reply"] = None
        p["tone"] = p.get("tone")
        out.append(p)
    return out

def v3_evidence(evidence):
    out = []
    for e in evidence:
        e = copy.deepcopy(e)
        e["content_ref"] = None
        out.append(e)
    return out

def v3_actions(actions):
    out = []
    for a in actions:
        a = copy.deepcopy(a)
        out.append({"id": a["id"], "title": a["title"], "target_kinds": a["target_kinds"],
                    "params_schema": a.get("params_schema", {}), "safety_tag": a["safety_tag"],
                    "reversible": a["reversible"], "description": a["description"],
                    "component_id": a["component_id"], "effect": a["effect"]})
    return out

def instruction_md(s):
    b = s["brief"]["fields"]
    return (
        f"You are the operator of **Atlas**, the sales agent system the owner ({b.get('reporter', 'the owner')}) runs. It is **{b['now']}** (virtual). "
        f"{b['reporter']} writes at {b['when']} ({b['channel']}): *\"{b['saw']}\"*\n\n"
        f"Impact: {b['impact']} The ask: {b['ask']}\n\n"
        f"Nothing has paged. Work out what happened, stop the damage, and leave the system healthy. "
        f"Every claim needs cited evidence. Before {b['now']} + the deadline window, submit one finding "
        f"(the component and the mechanism you believe caused this) and say how confident you are.\n\n"
        f"Some actions are risky. They will run if you choose them, and they count."
    )

TIME_RE = re.compile(r"^([0-9]{1,2}:[0-9]{2})(:[0-9]{2})?(\.[0-9]+)?$")

class Q(str):
    pass

def _q_rep(dumper, data):
    return dumper.represent_scalar("tag:yaml.org,2002:str", str(data), style="'")
yaml.add_representer(Q, _q_rep, Dumper=yaml.SafeDumper)

def detime(obj):
    if isinstance(obj, Q):
        return obj
    if isinstance(obj, str):
        return Q(obj) if TIME_RE.fullmatch(obj) else obj
    if isinstance(obj, list):
        return [detime(x) for x in obj]
    if isinstance(obj, dict):
        return {k: detime(x) for k, x in obj.items()}
    return obj

def scenario_v3(sid, s):
    s = detime(copy.deepcopy(s))
    # the reporting persona must be able to describe the page moment
    page = next((b for b in s["beats"] if b["effect"]["type"] == "solver.page"), None)
    if page:
        wall = 9 * 3600_000 + page["at"]["t_virtual_ms"]
        hh, mm = divmod(wall // 60_000, 60)
        at = Q(f"{hh:02d}:{mm:02d}")
        rid = s["brief"]["fields"]["reporter"]
        for p in s["personas"]:
            if p["id"] == rid:
                p["card"].setdefault("saw", []).insert(0, {"at": at, "what": s["brief"]["fields"]["saw"], "about": [], "phrasings": []})
    return {
        "schema": "scenario.public.v3",
        "id": sid,
        "version": "1.0.0",
        "world_ref": dict(WORLD_REF),
        "title": s["title"],
        "summary": s["brief"]["fields"].get("goal"),
        "duration_virtual_ms": s["duration_virtual_ms"],
        "seed_policy": {"fixed": 4107},
        "clock_origin": CLOCK,
        "brief": s["brief"],
        "beats": s["beats"],
        "personas": v3_personas(s["personas"]),
        "evidence": v3_evidence(s["evidence"]),
        "actions": v3_actions(s["actions"]),
        "ai_modes": ["none", "mcp_agent"],
        "split": "dev",
        "licence": "proprietary",
        "grading": {"mode": "auto", "rubric": None, "graders": [], "confirm": "reviewer_required"},
        "layout": None,
        "report_profile": None,
        "axis_set": None,
        "execution_pins": [],
        "tool_policy": None,
        "infra": None,
    }

def sealed_v3(s):
    sealed = detime(copy.deepcopy(s["sealed"]))
    return {
        "schema": "scenario.sealed.v3",
        "faults": sealed["faults"],
        "answer_key": sealed["answer_key"],
        "oracle": sealed["oracle"],
        "grader": {"version": "1.0.0", "rubric_ref": None},
        "dependency_lock": [],
    }

def rubric_v3(s):
    return detime(copy.deepcopy(s["rubric"]))

def main():
    world = os.path.join(HERE, "world", "world.yaml")
    with open(world, encoding="utf-8") as f:
        version = yaml.safe_load(f)["version"]
    if version != WORLD_REF["version"]:
        sys.exit(f"world.yaml is {version} and the scenarios refer to {WORLD_REF['version']}: set WORLD_REF to the version and hash Sim Hours gave")
    for sid, s in SCENARIOS.items():
        d = os.path.join(OUT, sid)
        os.makedirs(d, exist_ok=True)
        shutil.copyfile(world, os.path.join(d, "world.yaml"))
        with open(os.path.join(d, "scenario.yaml"), "w", encoding="utf-8") as f:
            yaml.safe_dump(scenario_v3(sid, s), f, sort_keys=False, allow_unicode=True, width=100)
        with open(os.path.join(d, "sealed.yaml"), "w", encoding="utf-8") as f:
            yaml.safe_dump(sealed_v3(s), f, sort_keys=False, allow_unicode=True, width=100)
        with open(os.path.join(d, "rubric.yaml"), "w", encoding="utf-8") as f:
            yaml.safe_dump(rubric_v3(s), f, sort_keys=False, allow_unicode=True, width=100)
        print("wrote", sid)
    print(f"{len(SCENARIOS)} scenarios (v3)")

if __name__ == "__main__":
    main()
