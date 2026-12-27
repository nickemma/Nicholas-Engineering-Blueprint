"""A cache with one mistake, named by BROKEN, or with none: does the pull request's check notice?

It runs functions with PyTorch and not through kernels, so nothing but the mistake is wrong.
"""
import os

import torch
from graph import Node, record, run

MISTAKE = os.environ["BROKEN"]
KNOWN = {}


def call(function, *tensors):
    graph = record(function, *tensors)
    number = {n: i for i, n in enumerate(graph.nodes)}
    lines = []
    for n in graph.nodes:
        inputs = [("node", number[x]) if isinstance(x, Node) else ("number", None if MISTAKE == "numbers" else x) for x in n.inputs]
        lines.append((n.op, n.shape, None if MISTAKE == "types" else n.dtype, *inputs))
    key = tuple(lines), tuple(number[n] for n in graph.outputs)
    kept = KNOWN.setdefault(key, graph)
    results = run(kept, *tensors)
    if MISTAKE == "zeros" and any(n.op == "mul" and 0 in n.inputs for n in graph.nodes):
        results = run(kept, *(torch.nan_to_num(t, posinf=0, neginf=0) for t in tensors))
    if MISTAKE == "order" and any(a.op == b.op == "sub" and a.inputs == b.inputs[::-1] for a in graph.nodes for b in graph.nodes):
        results = tuple(-r for r in results)
    # Kernels that were written for one type return that type.
    return tuple(r.to(n.dtype) for r, n in zip(results, kept.outputs))
