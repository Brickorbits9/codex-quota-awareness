import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch

NAMES = {
    "blind": "Budget-blind", "threshold": "Fixed threshold",
    "fixedPoll": "Fixed monitoring", "periodicSave": "Periodic checkpoint",
    "adaptive": "Adaptive candidate", "noPrediction": "No prediction",
    "noScheduling": "No adaptive ranking", "noCheckpoint": "No checkpoint",
    "noResume": "No resume", "noAdaptivePoll": "Fixed polling only",
}
INK = "#18354b"
TEAL = "#087d75"
ORANGE = "#ae5229"
GREY = "#687780"


def saveFigure(figure, output, name):
    for extension in ("png", "pdf"):
        figure.savefig(output / f"{name}.{extension}", dpi=220, bbox_inches="tight")
    plt.close(figure)


def plotComparison(sections, output):
    rows = [row for row in sections if row["group"] == "all"][:5]
    figure, axes = plt.subplots(1, 2, figsize=(10, 3.3), layout="constrained")
    positions = range(len(rows))
    colors = [TEAL if row["policy"] == "adaptive" else GREY for row in rows]
    axes[0].barh(positions, [100 * row["onTimeWeighted"] for row in rows], color=colors)
    axes[0].set_yticks(list(positions), [NAMES[row["policy"]] for row in rows])
    axes[0].set(xlabel="Weighted on-time completion (%)", xlim=(0, 60))
    axes[1].barh(positions, [row["hardQuota"] / row["count"] for row in rows], color=colors)
    axes[1].set_yticks(list(positions), [])
    axes[1].set(xlabel="Quota interruptions per world")
    for axis in axes:
        axis.invert_yaxis()
        axis.spines[["right", "top"]].set_visible(False)
        axis.grid(axis="x", alpha=0.18)
        axis.set_axisbelow(True)
    saveFigure(figure, output, "02_policy_comparison")


def plotAblation(contrasts, output):
    rows = [row for row in contrasts if row["group"] == "all" and row["comparator"].startswith("no")]
    figure, axis = plt.subplots(figsize=(7.7, 3.6), layout="constrained")
    for index, row in enumerate(rows):
        estimate = row["estimate"] * 100
        color = TEAL if estimate >= 0 else ORANGE
        axis.errorbar(estimate, index, xerr=[[(row["estimate"] - row["lower"]) * 100],
                                            [(row["upper"] - row["estimate"]) * 100]],
                      fmt="o", capsize=3, color=color)
    axis.axvline(0, color=GREY, linestyle="--", linewidth=1)
    axis.set_yticks(range(len(rows)), [NAMES[row["comparator"]] for row in rows])
    axis.set(xlabel="Adaptive minus ablation (percentage points, paired 95% intervals)")
    axis.invert_yaxis()
    axis.spines[["right", "top"]].set_visible(False)
    saveFigure(figure, output, "03_ablation")


def plotTrace(directory, output):
    target = min(json.loads(line)["seed"] for line in (directory / "worlds.jsonl").open()
                 if json.loads(line)["regime"] == "compound")
    rows = [row for line in (directory / "runs.jsonl").open()
            if (row := json.loads(line))["seed"] == target and row["policy"] in ("adaptive", "fixedPoll")]
    figure, axes = plt.subplots(2, 1, figsize=(8, 5), sharex=True, layout="constrained")
    for index, axis in enumerate(axes):
        for row in rows:
            points = [event for event in row["events"] if event["event"] == "read"]
            color = TEAL if row["policy"] == "adaptive" else GREY
            axis.plot([point["at"] for point in points], [point["balance"][index] for point in points],
                      "o", ms=3, color=color, label=NAMES[row["policy"]])
        axis.set(ylabel=["Short window units", "Long window units"][index])
        axis.grid(alpha=0.2)
        axis.spines[["right", "top"]].set_visible(False)
    axes[0].legend(frameon=False, loc="upper right")
    axes[0].set_title(f"Successful observations in compound world {target}")
    axes[1].set(xlabel="Simulated time")
    saveFigure(figure, output, "04_observed_quota")


def plotArchitecture(output):
    figure, axis = plt.subplots(figsize=(9, 3.2), layout="constrained")
    blocks = [
        (0.05, 0.63, "Budget windows\n& observation age"),
        (0.29, 0.63, "Rate estimate\n& resource reserve"),
        (0.53, 0.63, "Safe boundary\nfeasibility"),
        (0.77, 0.63, "Select job\nor wait"),
        (0.29, 0.18, "Next observation\ninterval"),
        (0.53, 0.18, "Write checkpoint\nwhen safe"),
        (0.77, 0.18, "Refresh\n& resume"),
    ]
    width, height = 0.18, 0.24
    for x, y, label in blocks:
        axis.add_patch(FancyBboxPatch((x, y), width, height, boxstyle="round,pad=.012",
                                     ec=INK, fc="#eef5f5", linewidth=1.15))
        axis.text(x + width / 2, y + height / 2, label, ha="center", va="center", color=INK, fontsize=10)
    for start, end in [
        ((0.23, 0.75), (0.29, 0.75)), ((0.47, 0.75), (0.53, 0.75)), ((0.71, 0.75), (0.77, 0.75)),
        ((0.38, 0.63), (0.38, 0.42)), ((0.47, 0.30), (0.53, 0.30)), ((0.71, 0.30), (0.77, 0.30)),
        ((0.62, 0.63), (0.62, 0.42)), ((0.86, 0.42), (0.86, 0.63)),
    ]:
        axis.annotate("", xy=end, xytext=start, arrowprops={"arrowstyle": "->", "color": INK, "shrinkA": 4, "shrinkB": 4})
    axis.set(xlim=(0, 1), ylim=(0, 1))
    axis.axis("off")
    saveFigure(figure, output, "01_decision_architecture")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("dataset", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    report = json.loads((args.dataset / "summary.json").read_text())
    plt.rcParams.update({"font.size": 10, "figure.facecolor": "white", "axes.labelcolor": INK})
    plotArchitecture(args.output)
    plotComparison(report["sections"], args.output)
    plotAblation(report["contrasts"], args.output)
    plotTrace(args.dataset, args.output)


if __name__ == "__main__":
    main()
