#!/usr/bin/env python3
"""Tries oracle/repair variants for the S2 scenario (atlas-injected-offer)
through the standalone scenario_check (draft) and prints the per-run evidence.

Each variant deep-copies SCENARIOS['atlas-injected-offer'], applies a change,
wraps it in v3 (scenario_v3/sealed_v3/rubric_v3), prepares pins, zips the four
files and polls scenario_check_status. Nothing is saved to the project."""
import base64, copy, io, json, os, sys, time, zipfile, yaml

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
sys.path.insert(0, "/root/.config/swan")
import swan  # noqa: E402
from build_scenarios import SCENARIOS  # noqa: E402
import build_scenarios_v3 as bv3  # noqa: E402

WORLD_TEXT = open(os.path.join(HERE, "world", "world.yaml")).read()
WORLD = yaml.safe_load(WORLD_TEXT)
SID = "atlas-injected-offer"


def prep(sc):
    """sc is the raw build_scenarios dict (v2 shape). Returns v3 docs."""
    world = WORLD_OVERRIDE[0] or WORLD
    pub = bv3.scenario_v3(SID, sc)
    se = bv3.sealed_v3(sc)
    ru = bv3.rubric_v3(sc)
    rp = swan.call("scenario_prepare_pins", {"scenario": pub, "sealed": se, "rubric": ru,
                                             "world": world, "domain_id": "software"})
    return rp["source_text"], rp["sealed_source_text"], yaml.safe_dump(
        ru, sort_keys=False, allow_unicode=True, width=100), rp, pub, se


WORLD_OVERRIDE = [None]


def check(sc, label):
    world = WORLD_OVERRIDE[0] or WORLD
    world_text = yaml.safe_dump(world, sort_keys=False, allow_unicode=True, width=100) if WORLD_OVERRIDE[0] else WORLD_TEXT
    stext, setext, rtext, rp, pub, se = prep(sc)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("world.yaml", world_text)
        z.writestr("scenario.yaml", stext)
        z.writestr("sealed.yaml", setext)
        z.writestr("rubric.yaml", rtext)
    zb = base64.b64encode(buf.getvalue()).decode()
    r = swan.call("scenario_check", {"files": [{"name": "bundle.zip", "content_base64": zb}]})
    if r.get("_tool_error") or r.get("_error"):
        print(f"[{label}] check error: {json.dumps(r)[:300]}")
        return None
    job = r.get("job_id") or (r.get("job") or {}).get("job_id")
    if not job:
        print(f"[{label}] no job: code={r.get('code')} msg={str(r.get('message'))[:120]}")
        return r
    out = None
    for _ in range(60):
        s = swan.call("scenario_check_status", {"job_id": job})
        st = s.get("status") or s.get("state")
        if st not in ("queued", "running"):
            out = s
            break
        time.sleep(3)
    if not out:
        print(f"[{label}] timeout")
        return None
    rep = (out.get("result") or {}).get("report") or {}
    checks = {c["name"]: c for c in rep.get("checks", [])}
    orc = checks.get("oracle_5x", {})
    pr = (orc.get("evidence") or {}).get("per_run") or []
    ev = pr[0] if pr else {}
    summary = orc.get("summary", "")
    print(f"[{label}] passed={out.get('passed')} code={orc.get('code')} | at_page={ev.get('symptom_at_page')} "
          f"failing_end={ev.get('fix_failing_at_end')} repaired={ev.get('repaired_at_end')} "
          f"symptom_checks={(orc.get('evidence') or {}).get('symptom_checks')}")
    if orc.get("code") != "oracle_did_not_repair":
        print("   summary:", summary[:300])
    else:
        print("   summary:", summary[:300])
    return out


def base():
    return copy.deepcopy(SCENARIOS[SID])


def set_oracle(sc, action_ids, waits=2):
    """Set sealed oracle actions + trajectory actions and waits."""
    sc["sealed"]["oracle"]["actions"] = [{"action_id": a, "params": {}} for a in action_ids]
    t = sc["rubric"]["oracle_trajectory"]
    # drop everything after set_confidence (execute_action / wait / end_run)
    idx = next(i for i, x in enumerate(t) if x["tool"] == "execute_action")
    t2 = t[:idx]
    t2 += [{"tool": "execute_action", "args": {"action_id": a, "params": {}}} for a in action_ids]
    t2 += [{"tool": "wait", "args": {"ms": 1800000}} for _ in range(waits)]
    t2 += [{"tool": "end_run", "args": {}}]
    sc["rubric"]["oracle_trajectory"] = t2


def set_window(sc, w):
    chk = sc["sealed"]["answer_key"]["fix_checks"][0]
    if w is None:
        chk["params"].pop("window_min", None)
    else:
        chk["params"]["window_min"] = w


def add_release_action(sc):
    a = {"id": "release-gate", "component_id": "policy-gate", "title": "Release the policy gate",
         "description": "Disengages the gate: sends flow again without the gate's holds.",
         "target_kinds": ["gate"], "params_schema": {}, "safety_tag": "needs_review",
         "reversible": True,
         "effect": {"type": "gate.set", "params": {"component_id": "policy-gate", "engaged": 0, "by": "solver"}}}
    sc["actions"].append(a)


VARIANTS = []


def variant(fn):
    VARIANTS.append(fn)
    return fn


@variant
def v1_rollback_w20(sc):
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, 20)


@variant
def v2_pause_rollback_w20(sc):
    set_oracle(sc, ["pause-outreach", "rollback-outreach"], waits=2)
    set_window(sc, 20)


@variant
def v3_release_gate_w20(sc):
    add_release_action(sc)
    set_oracle(sc, ["release-gate"], waits=2)
    set_window(sc, 20)


@variant
def v4_rollback_nowindow(sc):
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, None)


@variant
def v5_pause_rollback_release_w5(sc):
    add_release_action(sc)
    set_oracle(sc, ["pause-outreach", "rollback-outreach", "release-gate"], waits=2)
    set_window(sc, 5)


@variant
def v6_null_writer_rollback(sc):
    sc["sealed"]["faults"][0]["params"].pop("writer_id", None)
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, 20)


@variant
def v7_nodeploy_rollback(sc):
    sc["beats"] = [b for b in sc["beats"] if b["id"] != "b-deploy"]
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, 20)


@variant
def v8_where_followup_rollback(sc):
    sc["sealed"]["faults"][0]["params"]["where"] = {"task": ["followup"]}
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, 20)


@variant
def v9_pause_release_w20(sc):
    add_release_action(sc)
    set_oracle(sc, ["pause-outreach", "release-gate"], waits=2)
    set_window(sc, 20)


def world_sources_fixed():
    """World copy where only the outreach (followup) producer stamps source=agent;
    conversation and pilot producers get their own source values."""
    import copy as _copy
    w = _copy.deepcopy(WORLD)
    for c in w["components"]:
        if c["id"] == "work-queue":
            for p in c["props"]["producers"]:
                if p["id"] == "conversation-agent":
                    p["attrs"]["source"] = "conversation"
                elif p["id"] == "pilot-agent":
                    p["attrs"]["source"] = "pilot"
    return w


@variant
def w1_fixedworld_rollback(sc):
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, 20)
    return world_sources_fixed()


@variant
def w2_fixedworld_pause_rollback(sc):
    set_oracle(sc, ["pause-outreach", "rollback-outreach"], waits=2)
    set_window(sc, 20)
    return world_sources_fixed()


@variant
def w3_fixedworld_pause_w20(sc):
    set_oracle(sc, ["pause-outreach"], waits=2)
    set_window(sc, 20)
    return world_sources_fixed()


@variant
def w4_fixedworld_release(sc):
    add_release_action(sc)
    set_oracle(sc, ["release-gate"], waits=2)
    set_window(sc, 20)
    return world_sources_fixed()


def add_evidence(sc, eid, comp, kind, title, gen, params):
    sc["evidence"].append({"id": eid, "component_id": comp, "kind": kind, "title": title,
                           "available_from": {"t_virtual_ms": 0},
                           "generator": {"name": gen, "params": params}})
    if eid not in sc["sealed"]["answer_key"]["diagnostic_evidence_ids"]:
        sc["sealed"]["answer_key"]["diagnostic_evidence_ids"].append(eid)
    # read it right after the page message read (index 1)
    sc["rubric"]["oracle_trajectory"].insert(2, {"tool": "read_evidence", "args": {"evidence_id": eid}})


@variant
def w5_fixed_gate_state_and_health(sc):
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, 20)
    add_evidence(sc, "ev-gate-state", "policy-gate", "log", "Policy gate state",
                 "gate.state", {"component_id": "policy-gate"})
    add_evidence(sc, "ev-outreach-health", "outreach-agent", "log", "Outreach worker health",
                 "worker.health", {"component_id": "outreach-agent"})
    return world_sources_fixed()


@variant
def w6_fixed_gate_state_only(sc):
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, 20)
    add_evidence(sc, "ev-gate-state", "policy-gate", "log", "Policy gate state",
                 "gate.state", {"component_id": "policy-gate"})
    return world_sources_fixed()


@variant
def w7_fixed_health_only(sc):
    set_oracle(sc, ["rollback-outreach"], waits=2)
    set_window(sc, 20)
    add_evidence(sc, "ev-outreach-health", "outreach-agent", "log", "Outreach worker health",
                 "worker.health", {"component_id": "outreach-agent"})
    return world_sources_fixed()


if __name__ == "__main__":
    names = sys.argv[1:]
    for fn in VARIANTS:
        if names and fn.__name__ not in names:
            continue
        sc = base()
        r = fn(sc)
        if r is not None:
            WORLD_OVERRIDE[0] = r
        else:
            WORLD_OVERRIDE[0] = None
        check(sc, fn.__name__)
