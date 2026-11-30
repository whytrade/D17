"""Figures for the proposal.

Every D17 mainnet launch is a data point (charts/launches.json, read from chain by read_launches.mjs), taken at the
moment its pool opened: the pool's ETH and tokens, and the tokens holders had. The maths is what the contract runs:
constant product with the 0.3% fee kept in the pool, and a burn that pays pool ETH x tokens burned / holders' tokens
and takes the same slice of the pool. The test suite checks it on Uniswap V4 (npm test, results.json).
Run: node charts/read_launches.mjs && python charts/make_charts.py
"""
import json
import os
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

OUT = os.path.dirname(os.path.abspath(__file__))
FEE = 0.997

# A plot style of its own: soft blue-grey plot area, white grid, a bright categorical palette.
BLUE, RED, GREEN, PURPLE, ORANGE, CYAN, PINK = "#636efa", "#ef553b", "#00cc96", "#ab63fa", "#ffa15a", "#19d3f3", "#ff6692"
INK, DIM, PLOT_BG = "#2a3f5f", "#5a6b85", "#e5ecf6"
LAUNCH_COLOURS = [BLUE, RED, ORANGE, PURPLE, CYAN, PINK]

plt.rcParams.update({
    "font.family": "Helvetica", "font.size": 10.5, "text.color": INK,
    "axes.titlesize": 13, "axes.titleweight": "bold", "axes.titlecolor": INK, "axes.titlelocation": "left",
    "axes.titlepad": 12, "axes.labelcolor": INK, "axes.labelsize": 10.5, "axes.facecolor": PLOT_BG,
    "axes.edgecolor": PLOT_BG, "axes.grid": True, "axes.axisbelow": True, "grid.color": "white", "grid.linewidth": 1.1,
    "xtick.color": INK, "ytick.color": INK, "xtick.major.size": 0, "ytick.major.size": 0,
    "axes.spines.top": False, "axes.spines.right": False, "axes.spines.left": False, "axes.spines.bottom": False,
    "figure.facecolor": "white", "legend.frameon": True, "legend.framealpha": 0.92, "legend.edgecolor": "white",
    "legend.fontsize": 9.5,
})


def fig(w=8.6, h=5.2):
    return plt.subplots(figsize=(w, h), dpi=200)


def save(f, name):
    f.tight_layout()
    f.savefig(os.path.join(OUT, name), facecolor="white")
    plt.close(f)


# Pool state p = [E, T, S]: the pool's ETH, the pool's tokens, holders' tokens.
def sell(p, q):
    E, T, S = p
    out = E * q * FEE / (T + q * FEE)
    p[:] = [E - out, T + q, S - q]
    return out


def buy(p, eth):
    E, T, S = p
    got = T * eth * FEE / (E + eth * FEE)
    p[:] = [E + eth, T - got, S + got]
    return got


def burn(p, q):
    E, T, S = p
    f = q / S
    p[:] = [E * (1 - f), T * (1 - f), S - q]
    return E * f


def best_take(p0, steps=3000):
    """Most anyone gains by buying from the pool and cashing what they bought in, as a share of the pool's ETH."""
    E0 = p0[0]
    best = 0.0
    for k in range(1, steps):
        p = list(p0)
        eth = k * 0.0005 * E0
        got = buy(p, eth)
        best = max(best, burn(p, got) - eth)
    return best / E0


# Every D17 mainnet launch, at its open. Paid = what buyers paid per token on average.
data = json.load(open(os.path.join(OUT, "launches.json")))
launches = []
for l in data["launches"]:
    if not l.get("officialWethUsedForLp"):
        continue
    E, T = l["officialWethUsedForLp"], l["officialTokenUsedForLp"]
    S = l["totalSupply"] - l["dead"] - T
    sold = S - (l["manualDistributionTokens"] or 0)
    launches.append({"ticker": l["symbol"], "p0": [E, T, S], "paid": l["totalCommittedWeth"] / sold,
                     "supply": l["totalSupply"], "sold": sold, "creator": l["manualDistributionTokens"] or 0,
                     "raise": l["totalCommittedWeth"]})

# What each holder gets back, per ETH paid: the first and last 10% to sell today, and everyone with the burn ----------
today, burnv, stuck = [], [], []
for l in launches:
    p = list(l["p0"]); q = p[2] / 10
    today.append([100 * sell(p, q) / q / l["paid"] for _ in range(10)])
    burnv.append(100 * l["p0"][0] / l["p0"][2] / l["paid"])
    stuck.append(100 * p[0] / l["p0"][0])
today = np.array(today)
burnv = np.array(burnv)

# Fig. 1: every launch, the pool empties with the burn and never with selling --------------------------------------
f, ax = fig()
xs = np.linspace(0, 1, 201)
burn_line = 100 * (1 - xs)
top = np.zeros_like(xs)
for l, col in zip(launches, LAUNCH_COLOURS):
    S0 = l["p0"][2]
    ys = []
    for x in xs:
        p = list(l["p0"])
        if x > 0:
            sell(p, S0 * x)
        ys.append(100 * p[0] / l["p0"][0])
    ys = np.array(ys)
    top = np.maximum(top, ys)
    ax.plot(100 * xs, ys, color=col, lw=1.8, label=l["ticker"])
    ax.plot(100 * xs[::20], ys[::20], "o", color=col, ms=3.5)
ax.fill_between(100 * xs, burn_line, top, color=RED, alpha=0.08, lw=0)
ax.plot(100 * xs, burn_line, color=GREEN, lw=3, ls=(0, (6, 2.5)), label="Burning (any launch)")
ax.text(99, 72, "45–60% stays stuck\nwhen holders sell", ha="right", va="center", fontsize=9.5, color=INK)
ax.annotate("0 left\nburning", (99, 3), xytext=(-8, 6), textcoords="offset points", ha="right", va="bottom",
            fontsize=9.5, color=GREEN)
ax.set_xlim(0, 101)
ax.set_ylim(0, 102)
ax.set_xlabel("Holders who have left (%)")
ax.set_ylabel("ETH left in the pool (%)")
ax.set_title("Fig. 1  Burning empties the pool; selling never does")
ax.legend(loc="lower left", ncol=2, title="Selling, by launch", title_fontsize=9)
save(f, "fig1_pool_empties.png")

# Fig. 2: each launch, today's range against the burn ------------------------------------------------------------------
f, ax = fig(8.6, 5.0)
order = sorted(range(len(launches)), key=lambda i: burnv[i])
for row, i in enumerate(order):
    lo, hi = today[i][-1], today[i][0]
    ax.plot([lo, hi], [row, row], color=BLUE, lw=2.2, alpha=0.45, zorder=2)
    ax.plot(lo, row, "o", color=RED, ms=8, zorder=3, label="Today: last 10% to sell" if row == 0 else None)
    ax.plot(hi, row, "o", color=BLUE, ms=8, zorder=3, label="Today: first 10% to sell" if row == 0 else None)
    ax.plot(burnv[i], row, "D", color=GREEN, ms=9, mec="white", mew=1.2, zorder=4,
            label="With the burn: everyone" if row == 0 else None)
    ax.text(max(burnv[i], hi) + 2.4, row, f"{burnv[i]:.0f}%", va="center", fontsize=9, color=GREEN, fontweight="bold")
ax.set_yticks(range(len(order)))
ax.set_yticklabels([launches[i]["ticker"] for i in order])
ax.set_xlim(0, 106)
ax.set_ylim(-0.7, len(order) - 0.3)
ax.set_xlabel("ETH back per ETH paid (%)")
ax.set_title("Fig. 2  What holders get back, every D17 launch")
ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.16), ncol=3, fontsize=9, frameon=False)
save(f, "fig2_every_launch.png")

# Fig. 3: buying cheap tokens to cash them in ------------------------------------------------------------------------
def best_attack_taken(state):
    E = state[0]
    best_gain, taken = 0.0, 0.0
    for k in range(1, 6000):
        p = list(state)
        eth = k * 0.0005 * E
        got = buy(p, eth)
        gain = burn(p, got) - eth
        if gain > best_gain:
            best_gain, taken = gain, 100 * (E - p[0]) / E
    return taken


def option_c(l):
    p = list(l["p0"])
    sell(p, 0.9 * p[2])  # option C: nobody can redeem for 180 days, so 90% of holders sell into the pool first
    return best_attack_taken(p)


def with_burn(l):
    p = list(l["p0"])
    E = p[0]
    burn(p, buy(p, 0.10 * E))
    return 100 * (E - p[0]) / E


opt = [option_c(l) for l in launches]
ours = [with_burn(l) for l in launches]
f, ax = fig()
x = np.arange(len(launches)); w = 0.38
r1 = ax.bar(x - w / 2, opt, w, color=RED, label="Option C, after 90% of holders sold (best attack)")
r2 = ax.bar(x + w / 2, ours, w, color=BLUE, label="With the burn (buying with 10% of the pool's ETH)")
for rect, v in zip(r1, opt):
    ax.text(rect.get_x() + rect.get_width() / 2, v + 1.2, f"{v:.0f}%", ha="center", fontsize=9, color=INK)
for rect, v in zip(r2, ours):
    ax.text(rect.get_x() + rect.get_width() / 2, v + (1.2 if v >= 0 else -1.2), f"{v:+.1f}%", ha="center",
            va="bottom" if v >= 0 else "top", fontsize=9, color=INK)
ax.axhline(0, color=INK, lw=1)
ax.set_xticks(x)
ax.set_xticklabels([l["ticker"] for l in launches])
ax.set_ylim(-10, 100)
ax.set_ylabel("Taken from the ETH left in the pool (%)")
ax.set_xlabel("Below 0: the attacker loses and the pool keeps it")
ax.set_title("Fig. 3  Buying cheap tokens to cash them in")
ax.legend(loc="upper right")
save(f, "fig3_attack.png")

for l, t, b, st, o, u in zip(launches, today, burnv, stuck, opt, ours):
    E, T, S = l["p0"]
    sup = l["supply"]
    print(f"{l['ticker']:8s} sold {100*l['sold']/sup:.1f}% creator {100*l['creator']/sup:.1f}% pool {100*T/sup:.1f}% "
          f"dead {100*(sup-S-T)/sup:.1f}% | pool ETH {100*E/l['raise']:.1f}% of raise | opens at {100*(E/T)/l['paid']:.1f}% | "
          f"pool/holders {T/S:.2f} | today first {t[0]:.1f}% last {t[-1]:.1f}% stuck {st:.1f}% | "
          f"burn {b:.1f}% | option C {o:.1f}% | with the burn {u:+.2f}%")
