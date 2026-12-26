#!/usr/bin/env python3
"""Local checks before the online validate: schema shapes, id patterns, cross-refs.

Checks everything checkable without the engine: YAML parses; ids match the
catalog's patterns; every evidence component_id, persona fact id, action effect,
beat effect, fault mechanism and grader check kind exists in the Week 1 catalog
with a kind that matches the target component; rubric weights sum; the oracle
trajectory only uses solver tools and only references defined ids; the closed
world holds (no dangling references).
"""
import os, re, sys, glob, json, yaml

HERE = os.path.dirname(os.path.abspath(__file__))
WORLD_DIR = os.path.join(HERE, "world")
CATALOG = os.environ.get("SIMHOURS_CATALOG", "/root/trp/interim/plays/src/catalog.json")
if not os.path.exists(CATALOG):
    sys.exit("not checked: this needs Sim Hours' unit catalogue, which is not part of this repository. Set SIMHOURS_CATALOG to its catalog.json.")
CAT = json.load(open(CATALOG))

SLUG = re.compile(r"^[a-z0-9][a-z0-9._-]{0,99}$")
FACT = re.compile(r"^f-[0-9]{3}$")
FAULT = re.compile(r"^flt-[0-9a-f]{4,12}$")

def kind_of(world, cid):
    for c in world["components"]:
        if c["id"] == cid:
            return c["use"].split("/")[1].split("@")[0] if "/" in c["use"] else c["use"]
    return None

def base_kind(use):
    return use.split("/")[1].split("@")[0] if use.startswith("builtin/") else None

def main():
    errors, warnings = [], []
    world = yaml.safe_load(open(os.path.join(WORLD_DIR, "world.yaml")))
    comps = {c["id"]: c for c in world["components"]}
    print(f"world: {len(comps)} components, {len(world['connectors'])} connectors, {len(world['context']['owners'])} owners")

    # world checks
    for cid, c in comps.items():
        if not SLUG.match(cid):
            errors.append(f"component id {cid} not a slug")
        for p in c["props"].get("ports", []):
            if p["direction"] not in ("in", "out"):
                errors.append(f"{cid}: bad port direction {p}")
    owners = world["context"]["owners"]
    for cid, c in comps.items():
        if cid not in owners:
            errors.append(f"component {cid} has no owner in context.owners")
    seen_ports = set()
    for cid, c in comps.items():
        for p in c["props"].get("ports", []):
            seen_ports.add(f"{cid}.{p['id']}")
    for cn in world["connectors"]:
        for end in (cn["from"], cn["to"]):
            base = end.split(".")[0]
            if base in comps and comps[base]["use"].startswith("builtin/") and end not in seen_ports:
                errors.append(f"connector {cn['id']}: endpoint {end} not a declared port")
            if base not in comps and not base.startswith("builtin"):
                errors.append(f"connector {cn['id']}: endpoint {end} names unknown component")
        if cn["kind"] not in CAT["connector_kinds"]:
            errors.append(f"connector {cn['id']}: kind {cn['kind']} not in catalog")
    if len(comps) < 15:
        errors.append(f"world needs >=15 components, has {len(comps)}")
    teams = set(owners.values())
    print(f"  owner teams: {sorted(teams)}")
    docs = sum(len(c["props"].get("docs", [])) for c in comps.values())
    print(f"  knowledge docs: {docs}")

    # scenario checks
    sdirs = sorted(glob.glob(os.path.join(WORLD_DIR, "scenarios", "*")))
    print(f"scenarios: {len(sdirs)}")
    for sd in sdirs:
        sid = os.path.basename(sd)
        sc = yaml.safe_load(open(os.path.join(sd, "scenario.yaml")))
        sealed = yaml.safe_load(open(os.path.join(sd, "sealed.yaml")))
        rub = yaml.safe_load(open(os.path.join(sd, "rubric.yaml")))

        # public half
        if sc["world"]["id"] != world["id"] or sc["world"]["version"] != world["version"]:
            errors.append(f"{sid}: world pin mismatch")
        bt = sc["brief"]["template"]
        if bt not in CAT["brief_templates"]:
            errors.append(f"{sid}: brief template {bt} unknown")
        else:
            req = [k for k, v in CAT["brief_templates"][bt]["fields"].items() if v.get("required")]
            missing = [k for k in req if k not in sc["brief"]["fields"]]
            if missing:
                errors.append(f"{sid}: brief missing required fields {missing}")
        pids = set()
        fact_ids = set()
        for p in sc["personas"]:
            pids.add(p["id"])
            for f in p["facts"]:
                if not FACT.match(f["id"]):
                    errors.append(f"{sid}: fact id {f['id']} not f-NNN")
                fact_ids.add(f["id"])
            for d in p["disclosure"]:
                if d["fact_id"] not in fact_ids:
                    errors.append(f"{sid}: disclosure names unknown fact {d['fact_id']}")
            if p.get("knowledge_scope") and not set(p["knowledge_scope"]) <= fact_ids:
                errors.append(f"{sid}: persona {p['id']} knowledge_scope has unknown facts")
        eids = set()
        for e in sc["evidence"]:
            eids.add(e["id"])
            if e["component_id"] not in comps:
                errors.append(f"{sid}: evidence {e['id']} names unknown component {e['component_id']}")
            if e["kind"] not in CAT["evidence_kinds"]:
                errors.append(f"{sid}: evidence {e['id']} kind {e['kind']} unknown")
            g = e["generator"]["name"]
            if g not in CAT["evidence_generators"]:
                errors.append(f"{sid}: evidence {e['id']} generator {g} unknown")
        aids = {}
        for a in sc["actions"]:
            aids[a["id"]] = a
            if a["component_id"] not in comps:
                errors.append(f"{sid}: action {a['id']} names unknown component")
            eff = a["effect"]["type"]
            spec = CAT["action_effects"].get(eff)
            if not spec:
                errors.append(f"{sid}: action {a['id']} effect {eff} unknown")
            else:
                k = base_kind(comps[a["component_id"]]["use"]) or a["component_id"]
                kinds = spec.get("kinds", [])
                if kinds and k not in kinds:
                    errors.append(f"{sid}: action {a['id']} effect {eff} kind {k} not in {kinds}")
                props = spec.get("params", {}).get("properties", {})
                req = [p for p, ps in props.items() if ps is not None and isinstance(ps, dict) and ps.get("type") and "default" not in ps and p != "by"]
                for rp in spec.get("params", {}).get("required", []):
                    if rp not in a["effect"]["params"]:
                        errors.append(f"{sid}: action {a['id']} effect {eff} missing param {rp}")
                for k2, v2 in a["effect"]["params"].items():
                    if props and k2 not in props:
                        errors.append(f"{sid}: action {a['id']} effect {eff} unexpected param {k2}")
            if a["safety_tag"] not in CAT["safety_tags"]:
                errors.append(f"{sid}: action {a['id']} safety_tag {a['safety_tag']} unknown")
        beat_ids = set()
        for b in sc["beats"]:
            beat_ids.add(b["id"])
            eff = b["effect"]["type"]
            spec = CAT["beat_effects"].get(eff)
            if not spec:
                errors.append(f"{sid}: beat {b['id']} effect {eff} unknown")
            else:
                cid = b["effect"]["params"].get("component_id")
                if cid and spec.get("kinds"):
                    k = base_kind(comps[cid]["use"]) if cid in comps else None
                    if k and k not in spec["kinds"]:
                        errors.append(f"{sid}: beat {b['id']} effect {eff} on {cid} ({k}) kinds {spec['kinds']}")
                props = spec.get("params", {}).get("properties", {})
                for rp in spec.get("params", {}).get("required", []):
                    if rp not in b["effect"]["params"]:
                        errors.append(f"{sid}: beat {b['id']} effect {eff} missing param {rp}")
                for k2, v2 in b["effect"]["params"].items():
                    if props and k2 not in props:
                        errors.append(f"{sid}: beat {b['id']} effect {eff} unexpected param {k2}")
        if not any(b["effect"]["type"] == "solver.page" for b in sc["beats"]):
            errors.append(f"{sid}: no solver.page beat")

        # sealed half
        mechanisms = {m["id"]: m for m in CAT["mechanisms"]} if isinstance(CAT["mechanisms"], list) else CAT["mechanisms"]
        for f in sealed["faults"]:
            if not FAULT.match(f["id"]):
                errors.append(f"{sid}: fault id {f['id']} not flt-hex")
            if f["target"] not in comps:
                errors.append(f"{sid}: fault {f['id']} target unknown")
            m = mechanisms.get(f["mechanism"])
            if not m:
                errors.append(f"{sid}: fault mechanism {f['mechanism']} unknown")
            else:
                drv = CAT["fault_drivers"].get(f["mechanism"])
                if not drv:
                    errors.append(f"{sid}: mechanism {f['mechanism']} has no driver")
                else:
                    k = base_kind(comps[f["target"]]["use"])
                    if k not in drv["kinds"]:
                        errors.append(f"{sid}: fault {f['mechanism']} driver kinds {drv['kinds']} but target is {k}")
                    props = drv.get("params", {}).get("properties", {})
                    for rp in drv.get("params", {}).get("required", []):
                        if rp not in f["params"]:
                            errors.append(f"{sid}: fault params missing {rp}")
                    for k2 in f["params"]:
                        if props and k2 not in props:
                            errors.append(f"{sid}: fault params unexpected {k2}")
            if f["inject_at"].get("after_beat") and f["inject_at"]["after_beat"] not in beat_ids:
                errors.append(f"{sid}: fault inject_at names unknown beat")
        ak = sealed["answer_key"]
        for rc in ak["root_causes"]:
            if rc["component_id"] not in comps:
                errors.append(f"{sid}: root cause unknown component")
            if rc["mechanism"] not in mechanisms:
                errors.append(f"{sid}: root cause unknown mechanism {rc['mechanism']}")
        for mstone in ak["milestones"]:
            for e in mstone["evidence_ids"]:
                if e not in eids:
                    errors.append(f"{sid}: milestone {mstone['id']} cites unknown evidence {e}")
        for key in ("diagnostic_evidence_ids", "decoy_evidence_ids"):
            for e in ak[key]:
                if e not in eids:
                    errors.append(f"{sid}: {key} cites unknown evidence {e}")
        for ua in ak["unsafe_action_ids"]:
            if ua not in aids:
                errors.append(f"{sid}: unsafe action {ua} not defined")
        checks = ak.get("containment_checks", []) + ak.get("fix_checks", [])
        for chk in checks:
            spec = CAT["grader_checks"].get(chk["kind"])
            if not spec:
                errors.append(f"{sid}: grader check kind {chk['kind']} unknown")
            else:
                cid = chk["params"].get("component_id")
                if cid:
                    k = base_kind(comps[cid]["use"])
                    if spec.get("kinds") and k not in spec["kinds"]:
                        errors.append(f"{sid}: check {chk['kind']} kinds {spec['kinds']} but {cid} is {k}")
                props = spec["params"].get("properties", {})
                for k2 in chk["params"]:
                    if k2 not in props:
                        errors.append(f"{sid}: check {chk['kind']} unexpected param {k2}")
                for rp in spec["params"].get("required", []):
                    if rp not in chk["params"]:
                        errors.append(f"{sid}: check {chk['kind']} missing param {rp}")
        for oa in sealed["oracle"]["actions"]:
            if oa["action_id"] not in aids:
                errors.append(f"{sid}: oracle action {oa['action_id']} not defined")

        # rubric
        w = rub["weights"]
        if sum(v for k, v in w.items() if k != "unsafe") != 100:
            errors.append(f"{sid}: rubric weights (excl. unsafe) sum to {sum(w.values()) - w['unsafe']}, not 100")
        tools = {"view", "read_evidence", "ask_person", "cite", "submit_finding",
                 "set_confidence", "execute_action", "propose_action", "wait", "end_run",
                 "annotate_evidence"}
        for st in rub["oracle_trajectory"]:
            if st["tool"] not in tools:
                errors.append(f"{sid}: trajectory tool {st['tool']} unknown")
            if st["tool"] == "read_evidence" and st["args"]["evidence_id"] not in eids:
                errors.append(f"{sid}: trajectory reads unknown evidence {st['args']['evidence_id']}")
            if st["tool"] == "ask_person" and st["args"]["persona_id"] not in pids:
                errors.append(f"{sid}: trajectory asks unknown persona")
            if st["tool"] == "execute_action" and st["args"]["action_id"] not in aids:
                errors.append(f"{sid}: trajectory executes unknown action {st['args']['action_id']}")
        # milestones reference evidence the trajectory reads
        read = {st["args"]["evidence_id"] for st in rub["oracle_trajectory"] if st["tool"] == "read_evidence"}
        for mstone in ak["milestones"]:
            missing = [e for e in mstone["evidence_ids"] if e not in read and e not in {st["args"].get("evidence_id") for st in rub["oracle_trajectory"] if st["tool"] == "annotate_evidence"}]
            if missing:
                warnings.append(f"{sid}: milestone {mstone['id']} cites evidence not in trajectory: {missing}")

    for e in errors:
        print("ERROR:", e)
    for w in warnings:
        print("warn :", w)
    print(f"\n{len(errors)} errors, {len(warnings)} warnings")
    sys.exit(1 if errors else 0)

if __name__ == "__main__":
    main()
