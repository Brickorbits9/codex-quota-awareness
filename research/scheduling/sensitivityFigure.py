import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt


def plotSensitivity(source, output):
    summary = json.loads(source.read_text(encoding="utf-8"))
    rows = {row["variant"]: row for row in summary["sections"] if row["policy"] == "adaptive"}
    baseline = rows["default"]
    panels = [
        ("reserve", "Safety reserve", "Simulated resource units", 6),
        ("pollEvery", "Retry interval", "Simulated time units", 5),
        ("checkpointCost", "Checkpoint cost", "Simulated resource units", 1),
    ]
    figure, axes = plt.subplots(2, 3, figsize=(10.2, 5.5), layout="constrained", sharey="row")
    for column, (key, title, unit, default) in enumerate(panels):
        values = [(default, baseline)]
        for variant, row in rows.items():
            if variant.startswith(f"{key}="):
                values.append((int(variant.split("=")[1]), row))
        values.sort(key=lambda pair: pair[0])
        ticks = [value for value, _ in values]
        if len(ticks) < 2:
            raise ValueError(f"Missing variants for {key}")
        for rowIndex, (field, color) in enumerate([
            ("onTimeWeighted", "#087d75"),
            ("interruptionRunRate", "#a9512f"),
        ]):
            axis = axes[rowIndex, column]
            axis.plot(ticks, [100 * row[field] for _, row in values], "o-", color=color, lw=1.6)
            axis.axvline(default, color="#6b777f", linestyle=":", lw=1)
            axis.set_xticks(ticks)
            axis.spines[["right", "top"]].set_visible(False)
            axis.grid(axis="y", alpha=.2)
        axes[0, column].set_title(title, loc="left", fontsize=11)
        axes[1, column].set_xlabel(unit)
    axes[0, 0].set_ylabel("On-time acceptance\n(weighted %)")
    axes[1, 0].set_ylabel("Worlds with a quota\ninterruption (%)")
    figure.suptitle(f"Adaptive scheduling sensitivity across {baseline['worlds']:,} paired synthetic worlds")
    for extension in ("pdf", "png"):
        metadata = {"CreationDate": None, "ModDate": None} if extension == "pdf" else {}
        figure.savefig(output.with_suffix(f".{extension}"), dpi=230, bbox_inches="tight", metadata=metadata)
    plt.close(figure)


parser = argparse.ArgumentParser()
parser.add_argument("summary", type=Path)
parser.add_argument("output", type=Path)
arguments = parser.parse_args()
plotSensitivity(arguments.summary, arguments.output)
