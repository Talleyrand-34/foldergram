#!/usr/bin/env python3
"""
Adds the row that shows the cache to the Foldergram profiling dashboard.

The cache is what keeps the database from answering the same question over
and over: the summary of the AI queue, the backlog, the languages that are
already known. So the dashboard has to say how well it is doing its job:

  - the hit rate, which is the number that says how much of the repeated
    work the cache took away
  - the backend, which says whether the answers come from the cache server
    or from the process itself
  - the misses, which are the questions the cache could not answer
  - the errors, which are the times the cache server could not be reached

The script is idempotent: running it twice does not add the panels twice.
"""

import json
import os
import sys

PATH = sys.argv[1] if len(sys.argv) > 1 else "deploy/grafana/profiling.json"

# The data source of this Grafana. Another Grafana gives its Prometheus
# another UID, and then every panel answers "datasource not found", which
# looks exactly like an empty dashboard. The environment has the last word:
# DS_PROMETHEUS_UID=<uid> python3 add_cache_panels.py
DS = {
    "type": "prometheus",
    "uid": os.environ.get("DS_PROMETHEUS_UID", "PAE45454D0EDB9216")
}
ROW_TITLE = "Cache - the work that does not reach the database"
HIT_RATE_PANEL = "Hit rate"
BACKEND_PANEL = "The cache server"
READS_PANEL = "Answers per second"
MISSES_PANEL = "Questions the cache could not answer"
WRITES_PANEL = "Answers kept per second"
ERRORS_PANEL = "Times the cache server could not be reached"


def target(expr, legend, instant=False):
    t = {
        "datasource": DS,
        "editorMode": "code",
        "expr": expr,
        "legendFormat": legend,
        "range": not instant,
        "refId": "A",
    }
    if instant:
        t["instant"] = True
    return t


def stat(pid, title, expr, legend, grid, unit="short", steps=None, decimals=None, description=""):
    cfg = {
        "defaults": {
            "color": {"mode": "thresholds"},
            "mappings": [],
            "thresholds": {"mode": "absolute", "steps": steps or [{"color": "green", "value": None}]},
            "unit": unit,
        },
        "overrides": [],
    }
    if decimals is not None:
        cfg["defaults"]["decimals"] = decimals

    panel = {
        "datasource": DS,
        "fieldConfig": cfg,
        "gridPos": grid,
        "id": pid,
        "options": {
            "colorMode": "value",
            "graphMode": "area",
            "justifyMode": "auto",
            "orientation": "auto",
            "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
            "textMode": "auto",
            "wideLayout": True,
        },
        "pluginVersion": "11.0.0",
        "targets": [target(expr, legend, instant=True)],
        "title": title,
        "type": "stat",
    }
    if description:
        panel["description"] = description
    return panel


def timeseries(pid, title, exprs, grid, unit="short", description=""):
    """A time series with more than one line: exprs is a list of (expr, legend)."""
    panel = {
        "datasource": DS,
        "fieldConfig": {
            "defaults": {
                "color": {"mode": "palette-classic"},
                "custom": {
                    "axisBorderShow": False,
                    "axisCenteredZero": False,
                    "axisColorMode": "text",
                    "axisLabel": "",
                    "axisPlacement": "auto",
                    "barAlignment": 0,
                    "drawStyle": "line",
                    "fillOpacity": 10,
                    "gradientMode": "none",
                    "hideFrom": {"legend": False, "tooltip": False, "viz": False},
                    "lineInterpolation": "linear",
                    "lineWidth": 1,
                    "pointSize": 5,
                    "scaleDistribution": {"type": "linear"},
                    "showPoints": "never",
                    "spanNulls": False,
                    "stacking": {"group": "A", "mode": "none"},
                    "thresholdsStyle": {"mode": "off"},
                },
                "mappings": [],
                "thresholds": {"mode": "absolute", "steps": [{"color": "green", "value": None}]},
                "unit": unit,
            },
            "overrides": [],
        },
        "gridPos": grid,
        "id": pid,
        "options": {
            "legend": {"calcs": [], "displayMode": "list", "placement": "bottom", "showLegend": True},
            "tooltip": {"mode": "multi", "sort": "none"},
        },
        "targets": [
            {
                "datasource": DS,
                "editorMode": "code",
                "expr": expr,
                "legendFormat": legend,
                "range": True,
                "refId": chr(ord("A") + index),
            }
            for index, (expr, legend) in enumerate(exprs)
        ],
        "title": title,
        "type": "timeseries",
    }
    if description:
        panel["description"] = description
    return panel


def row(pid, title, grid):
    return {
        "collapsed": False,
        "gridPos": grid,
        "id": pid,
        "panels": [],
        "title": title,
        "type": "row",
    }


def main():
    with open(PATH, encoding="utf-8") as handle:
        dashboard = json.load(handle)

    panels = dashboard.get("panels", [])
    titles = {p.get("title") for p in panels}
    used_ids = {p.get("id") for p in panels}

    def free_id(start):
        candidate = start
        while candidate in used_ids:
            candidate += 1
        used_ids.add(candidate)
        return candidate

    if ROW_TITLE in titles:
        print("añadidos: nada (la fila ya estaba)")
        return 0

    # The row goes between the database and the bottleneck: the cache is what
    # keeps the database from being asked the same thing again.
    anchor = next(p for p in panels if p.get("title") == "The bottleneck - is it the database?")
    anchor_y = anchor["gridPos"]["y"]

    # Everything below the anchor moves down: the row is one line, its
    # panels are one line of six, and the two graphs below them are eight.
    ROW_HEIGHT = 1
    PANEL_HEIGHT = 4
    GRAPH_HEIGHT = 8
    shift = ROW_HEIGHT + PANEL_HEIGHT + GRAPH_HEIGHT

    for panel in panels:
        grid = panel.get("gridPos", {})
        if grid.get("y", 0) >= anchor_y:
            grid["y"] = grid.get("y", 0) + shift

    row_y = anchor_y
    panel_y = row_y + ROW_HEIGHT

    panels.append(row(free_id(200), ROW_TITLE, {"h": ROW_HEIGHT, "w": 24, "x": 0, "y": row_y}))

    hit_rate = (
        "sum(rate(foldergram_cache_hit_total[15m]))"
        " / clamp_min(sum(rate(foldergram_cache_hit_total[15m]))"
        " + sum(rate(foldergram_cache_miss_total[15m])), 0.0001)"
    )

    panels.append(
        stat(
            free_id(210),
            HIT_RATE_PANEL,
            hit_rate,
            "hit rate",
            {"h": PANEL_HEIGHT, "w": 4, "x": 0, "y": panel_y},
            unit="percentunit",
            steps=[
                {"color": "red", "value": None},
                {"color": "orange", "value": 0.5},
                {"color": "green", "value": 0.9},
            ],
            decimals=1,
            description=(
                "How many of the questions the cache was asked it could answer "
                "without going to the database. A low number means the answers "
                "are not being kept long enough, or that the questions are all "
                "different."
            ),
        )
    )

    panels.append(
        stat(
            free_id(211),
            BACKEND_PANEL,
            'sum(foldergram_cache_backend{backend="valkey"})',
            "valkey",
            {"h": PANEL_HEIGHT, "w": 4, "x": 4, "y": panel_y},
            steps=[
                {"color": "red", "value": None},
                {"color": "green", "value": 1},
            ],
            decimals=0,
            description=(
                "1 when the answers come from the cache server, 0 when they are "
                "kept inside the process. A 0 means the cache server cannot be "
                "reached; the application keeps working, but the answers are not "
                "shared and they do not survive a restart."
            ),
        )
    )

    panels.append(
        stat(
            free_id(212),
            READS_PANEL,
            "sum(rate(foldergram_cache_hit_total[5m])) + sum(rate(foldergram_cache_miss_total[5m]))",
            "reads",
            {"h": PANEL_HEIGHT, "w": 4, "x": 8, "y": panel_y},
            decimals=2,
            description="How many times the cache was asked for an answer.",
        )
    )

    panels.append(
        stat(
            free_id(213),
            MISSES_PANEL,
            "sum(rate(foldergram_cache_miss_total[5m]))",
            "misses",
            {"h": PANEL_HEIGHT, "w": 4, "x": 12, "y": panel_y},
            steps=[
                {"color": "green", "value": None},
                {"color": "orange", "value": 1},
            ],
            decimals=2,
            description=(
                "The questions the cache could not answer: they went to the "
                "database. This is the work the cache did not save."
            ),
        )
    )

    panels.append(
        stat(
            free_id(214),
            WRITES_PANEL,
            "sum(rate(foldergram_cache_write_total[5m]))",
            "writes",
            {"h": PANEL_HEIGHT, "w": 4, "x": 16, "y": panel_y},
            decimals=2,
            description="How many answers were kept.",
        )
    )

    panels.append(
        stat(
            free_id(215),
            ERRORS_PANEL,
            "sum(increase(foldergram_cache_error_total[1h])) or vector(0)",
            "errors",
            {"h": PANEL_HEIGHT, "w": 4, "x": 20, "y": panel_y},
            steps=[
                {"color": "green", "value": None},
                {"color": "orange", "value": 1},
                {"color": "red", "value": 10},
            ],
            decimals=0,
            description=(
                "Times the cache server could not be reached in the last hour. "
                "The application keeps working: the answers are kept inside the "
                "process until the server answers again."
            ),
        )
    )

    panels.append(
        timeseries(
            free_id(216),
            "The cache over time",
            [
                ("sum(rate(foldergram_cache_hit_total[5m]))", "answered"),
                ("sum(rate(foldergram_cache_miss_total[5m]))", "asked the database"),
                ("sum(rate(foldergram_cache_write_total[5m]))", "kept"),
            ],
            {"h": 8, "w": 12, "x": 0, "y": panel_y + PANEL_HEIGHT},
            unit="ops",
            description=(
                "What the cache did over time. The line that says 'asked the "
                "database' is the work that was not saved."
            ),
        )
    )

    panels.append(
        timeseries(
            free_id(217),
            "Which backend answers",
            [("sum by (backend) (foldergram_cache_backend)", "{{backend}}")],
            {"h": 8, "w": 12, "x": 12, "y": panel_y + PANEL_HEIGHT},
            description=(
                "The backend that answers. It falls back to the process when "
                "the cache server cannot be reached."
            ),
        )
    )

    dashboard["version"] = dashboard.get("version", 1) + 1
    with open(PATH, "w", encoding="utf-8") as handle:
        json.dump(dashboard, handle, indent=2, ensure_ascii=False)
        handle.write("\n")

    print("añadidos: la fila del cache")
    return 0


if __name__ == "__main__":
    sys.exit(main())
