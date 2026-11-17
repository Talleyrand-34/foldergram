#!/usr/bin/env python3
"""
Points a dashboard at the Prometheus data source of this Grafana.

The dashboards are written for one Grafana, where the data source has a
fixed UID. Another Grafana gives its data source another UID, and every
panel then answers "datasource not found" - which looks exactly like an
empty dashboard.

So the UID is not a constant of the dashboard but a parameter of it:

    python3 deploy/grafana/set_datasource.py deploy/grafana/foldergram-ai.json
    python3 deploy/grafana/set_datasource.py deploy/grafana/foldergram-ai.json <uid>

The UID can also come from the environment, which is what the deployment
does:

    DS_PROMETHEUS_UID=$(curl -s -u admin:... $GRAFANA/api/datasources | \
        python3 -c 'import json,sys; print(next(d["uid"] for d in json.load(sys.stdin) if d["type"]=="prometheus"))') \
        python3 deploy/grafana/set_datasource.py deploy/grafana/foldergram-ai.json

The script is idempotent: running it twice changes nothing.
"""

import collections
import json
import os
import sys

DEFAULT_UID = "PAE45454D0EDB9216"


def collect(node, found):
    """Every Prometheus data source of a dashboard, wherever it sits."""
    if isinstance(node, dict):
        if node.get("type") == "prometheus" and "uid" in node:
            found.add(node["uid"])
        for value in node.values():
            collect(value, found)
    elif isinstance(node, list):
        for value in node:
            collect(value, found)


def rewrite(node, uid):
    """Replaces the UID of every Prometheus data source of a dashboard."""
    if isinstance(node, dict):
        if node.get("type") == "prometheus" and "uid" in node:
            node["uid"] = uid
        for value in node.values():
            rewrite(value, uid)
    elif isinstance(node, list):
        for value in node:
            rewrite(value, uid)


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 1

    path = sys.argv[1]
    uid = sys.argv[2] if len(sys.argv) > 2 else os.environ.get("DS_PROMETHEUS_UID", DEFAULT_UID)

    with open(path, encoding="utf-8") as handle:
        dashboard = json.load(handle, object_pairs_hook=collections.OrderedDict)

    before = set()
    collect(dashboard, before)

    rewrite(dashboard, uid)

    with open(path, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(dashboard, indent=2, sort_keys=False) + "\n")

    print(f"{path}: data source {uid} (was {', '.join(sorted(before)) or 'none'})")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
