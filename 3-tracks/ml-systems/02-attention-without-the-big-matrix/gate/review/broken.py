"""A window kernel with one mistake, named by BROKEN, or with none: does the pull request's check notice?"""
import os

import torch

MISTAKE = os.environ["BROKEN"]


def window_attention(q, k, v, window, tile=None, warps=8):
    t, d = q.shape[1:]
    rows = torch.arange(t)[:, None]
    near = (rows.T <= rows) & (rows.T > rows - window - int(MISTAKE == "wide"))
    scores = q.double() @ k.double().transpose(1, 2)
    if MISTAKE == "halves" and q.dtype == torch.float16:
        scores = scores.half().double()
    out = (scores * d ** -0.5).masked_fill(~near, float("-inf")).softmax(-1) @ v.double()
    if MISTAKE == "holes" and window % 64:
        out[:, 128 + 63::64] = float("nan")
    return out.to(q.dtype)
