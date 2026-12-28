"""Exchange-graph centrality — which currencies are the market's connective tissue.

Two stdlib measures over the SAME liquidity-weighted exchange graph the rest of the app
already builds (`arbitrage.Graph`), so "central" means "a lot of executed value actually
flows here," not merely "many thin edges":

  * pagerank()         — HUB score: value flowing into/through a node. Drives the Board
                         "hub" chip.
  * betweenness_lite() — BRIDGE score: how often routes between other currencies pass
                         through a node. Drives the Convert bridge tie-break. "Lite" = it
                         reuses `Graph.iter_paths` (the exact DFS the route search uses),
                         bounded to the top-K currencies rather than all-pairs.
  * hubs()             — the top-N hub ids the Board lights up.

Pure over a Graph (no DB). NOT networkx: this must stay always-available
and dependency-free so a request can never depend on a heavy import (see CLAUDE.md
"Heavy analytics"). Computed live from the in-memory graph — nothing is persisted, so it
touches no DB and needs no snapshot.
"""

from __future__ import annotations

DAMPING = 0.85  # PageRank teleport/follow split (standard 0.85)
_MAX_ITER = 100  # power-iteration cap (converges in ~tens on these small graphs)
_TOL = 1e-9  # L1 convergence threshold
BRIDGE_TOP_K = 12  # betweenness enumerated among the K most valuable currencies
BRIDGE_MAX_STEPS = 3  # ...over paths this long, whatever the route search's max_steps: at 5 the all-pairs walk
# took ~36s per Convert (2026-10-05) for a score that only breaks genuine ties
HUB_N = 5  # how many currencies get the Board hub chip


def _weights(g, rv: dict[str, float]) -> dict[tuple[str, str], float]:
    """Directed edge weights = executed reference-value per hour (units/h × ref value of the
    source). Recipes and zero-volume/valueless edges carry no flow. This is exactly the
    measure board() already ranks counterpart markets by."""
    w: dict[tuple[str, str], float] = {}
    for (a, b), e in g.market_edges():  # markets only; a recipe carries no flow
        val = (e.vol_in_per_h or 0.0) * (rv.get(a) or 0.0)
        if val > 0:
            w[(a, b)] = val
    return w


def pagerank(g, rv: dict[str, float], d: float = DAMPING) -> dict[str, float]:
    """Weighted PageRank via power iteration; higher = more central 'hub'. Dangling nodes
    (no out-edges) redistribute their mass uniformly so no rank leaks. Sums to ~1."""
    w = _weights(g, rv)
    nodes = {a for a, _ in w} | {b for _, b in w}
    n = len(nodes)
    if n == 0:
        return {}
    out: dict[str, float] = {}  # node → total outgoing weight
    inc: dict[str, list[tuple[str, float]]] = {}  # node → [(src, weight)]
    for (a, b), val in w.items():
        out[a] = out.get(a, 0.0) + val
        inc.setdefault(b, []).append((a, val))
    pr = dict.fromkeys(nodes, 1.0 / n)
    dangling_nodes = [x for x in nodes if x not in out]
    inc_norm = [
        (b, [(a, d * val / out[a]) for a, val in srcs]) for b, srcs in inc.items()
    ]
    tele = (1.0 - d) / n
    d_over_n = d / n
    for _ in range(_MAX_ITER):
        dangling = 0.0
        for x in dangling_nodes:
            dangling += pr[x]
        base = tele + d_over_n * dangling
        nxt = dict.fromkeys(nodes, base)
        for b, srcs in inc_norm:
            acc = 0.0
            for a, w_norm in srcs:
                acc += pr[a] * w_norm
            nxt[b] = base + acc
        diff = 0.0
        for x in nodes:
            diff += abs(nxt[x] - pr[x])
        pr = nxt
        if diff < _TOL:
            break
    return pr


def betweenness_lite(
    g, rv: dict[str, float], top_k: int = BRIDGE_TOP_K, max_steps: int | None = None
) -> dict[str, float]:
    """BRIDGE score: fraction of enumerated top-K routes that pass through each node as an
    intermediate. Reuses `Graph.iter_paths` (the route-search DFS), bounded to ordered pairs
    among the `top_k` most valuable currencies and the same MAX_CANDIDATES cap the route
    search uses — that boundedness is what makes it 'lite' (not all-pairs betweenness)."""
    from .arbitrage import MAX_CANDIDATES

    if max_steps is None:
        max_steps = BRIDGE_MAX_STEPS
    memo = getattr(g, "_betweenness_memo", None)
    # Only reuse cache when iter_paths hasn't been monkeypatched on the instance (tests)
    patched = "iter_paths" in getattr(g, "__dict__", ())
    if (
        not patched
        and memo
        and memo[0] is rv
        and memo[1] == (len(g.edges), top_k, max_steps)
    ):
        return memo[2]
    nodes = {a for a, _ in g.edges} | {b for _, b in g.edges}
    ranked = sorted(nodes, key=lambda x: rv.get(x, 0.0), reverse=True)[:top_k]
    counts: dict[str, float] = {}
    total = 0
    for src in ranked:
        for dst in ranked:
            if src == dst:
                continue
            for seen, path in enumerate(g.iter_paths(src, dst, max_steps), 1):
                if seen > MAX_CANDIDATES:
                    break
                total += 1
                for e in path[
                    :-1
                ]:  # every edge's dst except the final one = intermediates
                    counts[e.dst] = counts.get(e.dst, 0.0) + 1.0
    res = {k: v / total for k, v in counts.items()} if total else {}
    if not patched:
        g._betweenness_memo = (rv, (len(g.edges), top_k, max_steps), res)
    return res


def _rank(g, rv: dict[str, float]) -> list[str]:
    pr = pagerank(g, rv)
    return sorted(pr, key=pr.__getitem__, reverse=True)


def hubs(g, rv: dict[str, float], n: int = HUB_N) -> set[str]:
    """The top-`n` most central currencies by PageRank — the set the Board hub chip lights. The ranking
    is computed once per graph state (the Board, Capital and the route search all ask for it, at
    different `n`); a graph that gains or loses edges, or a different value table, ranks again."""
    memo = getattr(
        g, "_hub_rank", None
    )  # (value table, edge count, ranking); holding rv keeps its id unique
    if not memo or memo[0] is not rv or memo[1] != len(g.edges):
        memo = (rv, len(g.edges), _rank(g, rv))
        g._hub_rank = memo
    return set(memo[2][:n])


def league_traded_value(g, rv: dict[str, float]) -> float:
    """Executed reference value per hour across every market, each market once. A trade shows on both of its sides
    (a sold for b, b sold for a); a market the graph holds one side of, or with one side unvalued, still counts whole."""
    pairs: dict[tuple[str, str], float] = {}
    for (a, b), w in _weights(g, rv).items():
        k = (a, b) if a < b else (b, a)
        pairs[k] = max(pairs.get(k, 0.0), w)
    return sum(pairs.values())


def traded_value(g, rv: dict[str, float]) -> dict[str, float]:
    """Executed reference value per hour flowing OUT of each currency (the weights PageRank runs over,
    summed per source): how much of a thing actually trades."""
    out: dict[str, float] = {}
    for (a, _b), w in _weights(g, rv).items():
        out[a] = out.get(a, 0.0) + w
    return out


def seed_missing(watchlist: list[str], hub_ids: set[str], reference: str) -> list[str]:
    """Hub currencies to add to the board's watchlist so the central markets show by default:
    the detected hubs not already watched, excluding the reference (never a board row).
    Stable-ordered, no duplicates. Empty when hubs aren't known yet (cold graph) so the
    one-time seed WAITS for real hubs rather than seeding nothing and marking itself done."""
    return [h for h in sorted(hub_ids) if h != reference and h not in watchlist]
