"""Draw one trade chart from a JSON spec (dark theme, same look as live/draw-trades.py).
Usage: python live/chart.py spec.json out.png
spec: {"title": str, "subtitle": str, "bars": [[t,o,h,l,c], ...] (epoch seconds, 15-min),
       "lines": [[price, label, color, style], ...], "marks": [[t, price, label, color], ...]}"""
import json
import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import matplotlib
matplotlib.use("Agg")
import matplotlib.dates as mdates  # noqa: E402
import matplotlib.pyplot as plt  # noqa: E402

NY = ZoneInfo("America/New_York")
spec = json.load(open(sys.argv[1], encoding="utf-8"))
out = sys.argv[2]

bars = [(datetime.fromtimestamp(t, tz=timezone.utc).astimezone(NY), o, h, l, c) for t, o, h, l, c in spec["bars"]]
fig, ax = plt.subplots(figsize=(12, 7.2), dpi=110)
fig.patch.set_facecolor("#0f1117")
ax.set_facecolor("#0f1117")
width = (bars[1][0] - bars[0][0]).total_seconds() / 86400 * 0.45 if len(bars) > 1 else 0.005
for dt, o, h, l, c in bars:
    x = mdates.date2num(dt)
    col = "#5fcf8f" if c >= o else "#ef7c68"
    ax.plot([x, x], [l, h], color=col, linewidth=1)
    lo, hi = sorted([o, c])
    ax.add_patch(plt.Rectangle((x - width / 2, lo), width, max(hi - lo, 0.5), color=col))
x0 = mdates.date2num(bars[0][0])
for price, label, color, style in spec["lines"]:
    ax.axhline(price, color=color, linestyle=style, linewidth=1.2)
for t, price, label, color in spec.get("marks", []):
    dt = datetime.fromtimestamp(t, tz=timezone.utc).astimezone(NY)
    ax.scatter([mdates.date2num(dt)], [price], color=color, s=120, zorder=5)
    ax.annotate(label, (mdates.date2num(dt), price), textcoords="offset points", xytext=(8, 8), color=color, fontsize=9)
if "xmin" in spec:  # time axis starts at the session start; it ends at the last candle
    ax.set_xlim(left=mdates.date2num(datetime.fromtimestamp(spec["xmin"], tz=timezone.utc).astimezone(NY)))
# price axis fitted to the candles and to entry / stop / range; far targets are noted, not drawn
# (a far target squashes the candles)
core = [h for _, _, h, _, _ in bars] + [l for _, _, _, l, _ in bars]
core += [p for p, lab, *_ in spec["lines"] if not lab.startswith("objectif")]
lo_p, hi_p = min(core), max(core)
span = hi_p - lo_p
pad = span * 0.12 + 0.5
ax.set_ylim(lo_p - pad, hi_p + pad)
far = []
for price, label, color, style in spec["lines"]:
    if label.startswith("objectif") and not (lo_p - pad < price < hi_p + pad):
        far.append((price, label, color))
        continue
    ax.axhline(price, color=color, linestyle=style, linewidth=1.2)
gap = (hi_p - lo_p + 2 * pad) * 0.045
placed = []
for price, label, color, style in sorted(spec["lines"], key=lambda x: x[0]):
    if any(price == f[0] for f in far):
        continue
    y = price
    if placed and y < placed[-1] + gap:
        y = placed[-1] + gap
    placed.append(y)
    ax.text(x0, y, f"  {label} {price:,.2f}  ".replace(",", " "), color=color, va="bottom", fontsize=9,
            bbox=dict(facecolor="#0f1117", edgecolor="none", pad=1))
for price, label, color in far:
    up = price > hi_p + pad  # the arrow points to where the target really is
    ax.text(0.01, 0.97 if up else 0.03, f"{'↑' if up else '↓'} {label} {price:,.2f} (hors cadre)".replace(",", " "),
            transform=ax.transAxes, color=color, va="top" if up else "bottom", fontsize=9)
# one arrow under (buy) or above (sell) the candle of each trade
for t, side in spec.get("arrows", []):
    adt = mdates.date2num(datetime.fromtimestamp(t, tz=timezone.utc).astimezone(NY))
    match = [b for b in bars if abs(mdates.date2num(b[0]) - adt) < 1e-9]
    if not match:
        continue
    _, o, h, l, c = match[0]
    off = (hi_p - lo_p + 2 * pad) * 0.09
    if side == 1:
        ax.annotate("", xy=(adt, l), xytext=(adt, l - off), arrowprops=dict(arrowstyle="-|>", color="#5fcf8f", lw=2))
        ax.text(adt, l - off, " achat", color="#5fcf8f", va="top", fontsize=9)
    else:
        ax.annotate("", xy=(adt, h), xytext=(adt, h + off), arrowprops=dict(arrowstyle="-|>", color="#ef7c68", lw=2))
        ax.text(adt, h + off, " vente", color="#ef7c68", va="bottom", fontsize=9)
ax.set_title(spec["title"].replace("$", r"\$"), color="#e8eaf2", fontsize=14, loc="left", pad=34)
ax.text(0, 1.02, spec["subtitle"].replace("$", r"\$"), transform=ax.transAxes, color="#9ba1b0", fontsize=10, va="bottom")
ax.tick_params(colors="#9ba1b0")
for s in ax.spines.values():
    s.set_color("#2a2e3a")
ax.grid(color="#222631", linewidth=0.6)
ax.xaxis.set_major_formatter(mdates.DateFormatter("%H:%M", tz=NY))
ax.set_xlabel("heure de New York", color="#9ba1b0")
fig.tight_layout()
fig.savefig(out, facecolor=fig.get_facecolor())
print("wrote", out)
