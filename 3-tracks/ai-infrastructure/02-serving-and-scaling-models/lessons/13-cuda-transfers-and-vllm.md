# 13 CUDA, transfers, and vLLM

> **Optional, and needs an NVIDIA GPU you rent.** The required path skips this lesson; the module's gate doesn't depend on it.

Read the [linear-algebra guide](../../../../math/03-linear-algebra/README.md) first: arithmetic intensity and the roofline explain why prefill, decode and tiny kernels hit different limits. CUDA has a host and device address space; transfer time and launch overhead are work too. Pinned host buffers allow efficient DMA, but pinning costs memory and setup, and `non_blocking=True` alone does not prove overlap. See [NVIDIA's CUDA best practices](https://docs.nvidia.com/cuda/cuda-c-best-practices-guide/).

**Evidence status:** no GPU is available in this checkout. These scripts are provided for a run on an authorised NVIDIA host. They have no measured output yet. If using a rented host, agree its budget first, record the rate, and stop/destroy the instance afterwards. First capture `nvidia-smi`, driver/CUDA versions, CPU/RAM, image/environment digest and the model revision. Use a fresh GPU-specific environment rather than the lab's CPU-only PyTorch index.

~~~bash
uv venv --python 3.12 .gpu-venv
# Choose a CUDA-enabled PyTorch build compatible with the provider's driver.
# Record the resolved packages with: uv pip freeze --python .gpu-venv/bin/python
~~~

A CUDA kernel maps blocks and threads onto indices; the final block may be partial. This one deliberately uses 1,003 elements to catch an omitted bounds check:


<!-- file: gpu/add.cu -->
~~~cpp
#include <cuda_runtime.h>
#include <cstdio>
#include <cstdlib>
#define CHECK(call) do { auto e=(call); if(e!=cudaSuccess) { \
 fprintf(stderr,"%s\n",cudaGetErrorString(e)); std::exit(1); } } while(0)
__global__ void add(const float* a, const float* b, float* c, int n) {
 int i=blockIdx.x*blockDim.x+threadIdx.x;
 if(i<n) c[i]=a[i]+b[i];
}
int main() {
 constexpr int n=1003;
 float *a,*b,*c;
 CHECK(cudaMallocManaged(&a,n*sizeof(float)));
 CHECK(cudaMallocManaged(&b,n*sizeof(float)));
 CHECK(cudaMallocManaged(&c,n*sizeof(float)));
 for(int i=0;i<n;i++){a[i]=i;b[i]=2*i;}
 add<<<(n+255)/256,256>>>(a,b,c,n);
 CHECK(cudaGetLastError()); CHECK(cudaDeviceSynchronize());
 for(int i=0;i<n;i++) if(c[i]!=3*i) return 2;
 std::puts("1003 elements correct, including the partial final block");
 CHECK(cudaFree(a)); CHECK(cudaFree(b)); CHECK(cudaFree(c));
}
~~~

~~~bash
nvcc -O2 gpu/add.cu -o gpu/add
compute-sanitizer ./gpu/add
~~~

**Break it:** remove `if(i<n)` and run compute-sanitizer. Restore the guard. A successful launch is not a successful kernel: check launch errors and synchronise before reading results.

This kernel is as far as this lesson goes into CUDA. The optional [C++ and CUDA deep dive](../../deep-dives/cpp-and-cuda/README.md) starts from it: shared memory, coalescing and a block reduction in an RMSNorm kernel, streams and late errors, `racecheck`, Nsight Systems and Nsight Compute, and the same kernel in Triton.

Now measure transfer **completion**, not the time to enqueue a copy. Allocate before timing, warm up, use repeated samples and check answers. PyTorch invokes CUDA here; this complements the kernel exercise above.


<!-- file: gpu/capture.py -->
~~~python
"""GPU-only evidence capture: warm up, synchronise, measure and verify."""

import json
import platform
import statistics
import time

import torch


def main():
    if not torch.cuda.is_available():
        raise SystemExit("not measured: CUDA device unavailable")
    torch.manual_seed(1)
    print(
        json.dumps(
            {
                "torch": torch.__version__,
                "cuda": torch.version.cuda,
                "gpu": torch.cuda.get_device_name(),
                "host": platform.platform(),
            }
        )
    )
    for n in (1 << 10, 1 << 20, 1 << 24):
        for pinned in (False, True):
            host = torch.ones(n, pin_memory=pinned)
            device = torch.empty(n, device="cuda")
            samples = []
            for i in range(12):
                torch.cuda.synchronize()
                start = time.perf_counter()
                device.copy_(host, non_blocking=pinned)
                torch.cuda.synchronize()  # measuring completion, not enqueue
                if i >= 2:
                    samples.append(time.perf_counter() - start)
            assert device.sum().item() == n
            print(
                json.dumps(
                    {
                        "bytes": n * 4,
                        "pinned": pinned,
                        "median_seconds": statistics.median(samples),
                    }
                )
            )
    n = 512
    a, b = torch.randn(n, n), torch.randn(n, n)
    reference = a @ b
    aa, bb = a.cuda(), b.cuda()
    torch.cuda.synchronize()
    samples = []
    for i in range(12):
        start, end = (
            torch.cuda.Event(enable_timing=True),
            torch.cuda.Event(enable_timing=True),
        )
        start.record()
        result = aa @ bb
        end.record()
        end.synchronize()
        if i >= 2:
            samples.append(start.elapsed_time(end))
    torch.testing.assert_close(result.cpu(), reference, rtol=1e-3, atol=1e-3)
    print(
        json.dumps(
            {
                "matmul_n": n,
                "median_ms": statistics.median(samples),
                "max_memory_bytes": torch.cuda.max_memory_allocated(),
            }
        )
    )


if __name__ == "__main__":
    main()
~~~

<!-- run: python3 -m py_compile gpu/capture.py -->

~~~bash
.gpu-venv/bin/python gpu/capture.py > gpu-results.jsonl
~~~

Explain why small transfers are dominated by fixed overhead, why pinning can matter for large transfers, and why the device matmul timer excludes host-device copies. Compare end-to-end time separately. A speedup without answer parity is not accepted. If a tolerance fails, investigate precision settings; do not silently widen it.

## See how busy the serving GPU is

Use the same Qwen 0.5B model for all four cases. Change the scheduler's maximum sequences per iteration between **1 and 8**, and the client's maximum in-flight requests between **1 and 8**. The client keeps an in-flight slot occupied until its stream ends. This is a closed-loop comparison of bounded concurrency, so use lesson 03's open-loop method to estimate an arrival-rate limit. [vLLM serving options](https://docs.vllm.ai/en/stable/cli/serve/)

| Maximum sequences per iteration | Client concurrency | What the comparison isolates |
|---|---:|---|
| 1 | 1 | A single request at a time |
| 8 | 1 | Raising the batch limit with only one request available |
| 1 | 8 | Concurrent clients competing for one scheduler slot |
| 8 | 8 | Concurrent clients that can share a scheduler iteration |

Keep the model revision, dtype, context, token budget per scheduler iteration, prompt sequence, output limit and host fixed. Disable prefix caching. Record the served revision and vLLM version, and reuse the same downloaded weights for every restart. Lease a whole NVIDIA GPU whose driver exposes device-wide utilisation. Run the client and samples on the GPU host, against loopback, so the SSH connection carries only terminal traffic. Prepare the regenerated `serve/src/serve/` and `gpu/` directories and the [frozen quality prompts](../evidence/2026-11-07/quality-set.json) before starting the rental.

Collect three separate signals during each workload:

- `nvidia-smi` GPU utilisation is the fraction of its recent sample interval with at least one kernel executing. A high reading can come from a kernel with limited throughput. Device memory used is an allocation reading in MiB and can stay high when the server is idle. [NVIDIA utilisation and memory fields](https://docs.nvidia.com/deploy/nvidia-smi/index.html)
- The vLLM gauges count cache occupancy, running requests and waiting requests. The KV fraction measures how much of the cache pool currently holds blocks. Multiply by 100 to report percent. Use the queue gauges to see whether the client is filling a batch or just building a queue. [vLLM metrics](https://docs.vllm.ai/en/stable/design/metrics/)
- The client measures first content, retains every request and counts completed output tokens from usage. Lesson 08's scorer divides the host cost for the whole measured request window by those tokens. Compute rental-wide cost separately using the actual bill, including setup, idle time and billing increments.

The runner uses the existing streaming client and scorer. Each case alternates between shorter and longer prompts with the same output cap. The warm-up and idle sample precede the measurement. GPU and engine readings are sampled about once per second during the load. Retain the individual samples because their maxima can miss brief spikes.

<!-- file: serve/src/serve/gpu_bench.py -->
~~~python
"""Measure a bounded vLLM workload and sample the device while it runs."""

import argparse
import json
import math
import statistics
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import asdict
from pathlib import Path
from urllib.request import urlopen

from serve.score import score
from serve.stream import chat

GAUGES = (
    "vllm:kv_cache_usage_perc",
    "vllm:num_requests_running",
    "vllm:num_requests_waiting",
)


def gauges(text):
    values = {}
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        series, value, *_ = line.split()
        name = series.split("{", 1)[0]
        if name in GAUGES:
            if name in values:
                raise ValueError(f"expected one engine series for {name}")
            values[name] = float(value)
    if values.keys() != set(GAUGES) or not all(
        math.isfinite(value) and value >= 0 for value in values.values()
    ):
        raise ValueError("missing or invalid vLLM gauges")
    if values[GAUGES[0]] > 1:
        raise ValueError("expected KV cache utilisation as a fraction")
    return values


def sample(url, device):
    fields = "utilization.gpu,memory.used,memory.total"
    result = subprocess.run(
        [
            "nvidia-smi",
            f"--id={device}",
            f"--query-gpu={fields}",
            "--format=csv,noheader,nounits",
        ],
        text=True,
        capture_output=True,
        check=True,
        timeout=3,
    )
    busy, used, total = (int(value) for value in result.stdout.strip().split(","))
    if not (0 <= busy <= 100 and 0 <= used <= total and total > 0):
        raise ValueError("invalid NVIDIA device sample")
    with urlopen(url + "/metrics", timeout=3) as response:
        values = gauges(response.read().decode())
    cache, running, waiting = (values[name] for name in GAUGES)
    return {
        "gpu_pct": busy,
        "used_mib": used,
        "total_mib": total,
        "kv_fraction": cache,
        "running": running,
        "waiting": waiting,
    }


def measure(url, model, device, concurrency, count):
    def request(i):
        # The same indexed workload is offered in every cell of the grid.
        context = "A producer must slow down when the bounded queue is full. " * (8, 64)[i % 2]
        prompt = f"Case {i}. {context} Give a long numbered list of ways to test backpressure."
        return {"id": i, **asdict(chat(url, prompt, 128, 20, model=model))}

    samples = []
    failure = None
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        start = time.monotonic()

        def timed_request(i):
            row = request(i)
            return row, time.monotonic() - start

        pending = [pool.submit(timed_request, i) for i in range(count)]
        while wait(pending, timeout=1).not_done:
            elapsed = time.monotonic() - start
            try:
                samples.append({"elapsed_s": elapsed, **sample(url, device)})
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                failure = str(exc)
                break
        finished = [future.result() for future in pending]
    seconds = max(end for _, end in finished)
    return (
        [row for row, _ in finished],
        [s for s in samples if s["elapsed_s"] < seconds],
        seconds,
        failure,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True)
    parser.add_argument("--device", required=True, help="GPU UUID as reported by nvidia-smi")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--batch-limit", type=int, required=True)
    parser.add_argument("--concurrency", type=int, required=True)
    parser.add_argument("--count", type=int, required=True)
    parser.add_argument("--hourly", type=float, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.batch_limit < 1 or not 0 < args.concurrency <= args.count:
        parser.error("require a positive batch limit and 0 < concurrency <= count")
    if not math.isfinite(args.hourly) or args.hourly < 0:
        parser.error("require a finite nonnegative hourly rate")
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")

    if args.output.exists():
        parser.error("choose a fresh output path")
    if not args.output.parent.is_dir():
        parser.error("create the output directory before running the benchmark")

    url = f"http://127.0.0.1:{args.port}"
    warm = chat(url, "Explain backpressure.", 128, 20, model=args.model)
    if warm.error or not warm.output_tokens:
        raise SystemExit(f"warm-up failed or omitted token usage: {warm.error}")
    time.sleep(2)
    idle = sample(url, args.device)
    rows, samples, seconds, failure = measure(
        url, args.model, args.device, args.concurrency, args.count
    )
    result = score(rows, seconds, args.hourly, quality=None)
    latencies = sorted(row["ttft"] for row in rows if not row["error"] and row["ttft"] is not None)
    tokens = result["output_tokens"]
    summary = {
        "model": args.model,
        "device": args.device,
        "batch_limit": args.batch_limit,
        "concurrency": args.concurrency,
        "hourly": args.hourly,
        "seconds": seconds,
        "idle": idle,
        "samples": samples,
        "sample_error": failure,
        **result,
        "output_tokens_per_second": tokens / seconds if tokens is not None else None,
        "p95_first_content_s": latencies[math.ceil(0.95 * len(latencies)) - 1]
        if latencies
        else None,
    }
    if samples:
        summary.update(
            median_gpu_pct=statistics.median(s["gpu_pct"] for s in samples),
            peak_used_mib=max(s["used_mib"] for s in samples),
            peak_kv_fraction=max(s["kv_fraction"] for s in samples),
            peak_running=max(s["running"] for s in samples),
            peak_waiting=max(s["waiting"] for s in samples),
        )
    with args.output.open("x") as output:
        json.dump({"summary": summary, "requests": rows}, output, indent=2)
        output.write("\n")
    print(json.dumps({k: v for k, v in summary.items() if k != "samples"}, indent=2))
    if failure or len(samples) < 5 or not tokens:
        raise SystemExit(
            "incomplete capture: inspect the saved samples, request failures and token usage"
        )


if __name__ == "__main__":
    main()
~~~

<!-- file: serve/tests/test_gpu_bench.py -->
~~~python
import json

import pytest

from serve import gpu_bench, stream


def test_gpu_gauges_require_one_finite_series_per_metric():
    metrics = (
        "# TYPE vllm:kv_cache_usage_perc gauge\n"
        'vllm:kv_cache_usage_perc{engine="0",model_name="lab"} 0.25\n'
        'vllm:num_requests_running{engine="0",model_name="lab"} 4\n'
        'vllm:num_requests_waiting{engine="0",model_name="lab"} 2\n'
    )
    assert gpu_bench.gauges(metrics) == dict(zip(gpu_bench.GAUGES, (0.25, 4, 2), strict=True))
    for invalid in (
        metrics.replace("0.25", "NaN"),
        metrics.replace("0.25", "25"),
        metrics + 'vllm:num_requests_running{engine="1",model_name="lab"} 4\n',
        metrics.rsplit("vllm:num_requests_waiting", 1)[0],
    ):
        with pytest.raises(ValueError):
            gpu_bench.gauges(invalid)


def test_vllm_stream_uses_named_model_and_authoritative_usage(monkeypatch):
    calls = []

    class Response:
        status = 200

        def __iter__(self):
            yield b'data: {"choices":[{"delta":{"content":"two tokens"}}]}\n'
            yield b'data: {"choices":[],"usage":{"completion_tokens":2}}\n'
            yield b"data: [DONE]\n"

    class Connection:
        def __init__(self, *args, **kwargs):
            pass

        def request(self, method, path, body, headers):
            calls.append(json.loads(body))

        def getresponse(self):
            return Response()

        def close(self):
            pass

    monkeypatch.setattr(stream.http.client, "HTTPConnection", Connection)
    result = stream.chat("http://127.0.0.1:8000", "Test", model="lab")
    assert not result.error and result.output_tokens == 2 and result.chunks == 1
    assert calls[0]["model"] == "lab" and "cache_prompt" not in calls[0]
    stream.chat("http://127.0.0.1:8000", "Test")
    assert calls[1]["cache_prompt"] is False and "model" not in calls[1]
~~~

The offline tests check the gauge contract and prove the client still counts server usage when it names a model. They run without a driver. A missing gauge, failed stream or missing usage must stay visible in the run record.

### Fit the runs into one rental

1. Before launching vLLM, run the kernel, sanitizer and transfer checks above. Record `nvidia-smi`, the resolved CUDA and vLLM environments, the model revision and the billed host rate. Keep the CUDA exercise and vLLM in their own environments. Identify the device with `nvidia-smi --query-gpu=uuid,name,driver_version --format=csv`.
2. Start the server in its vLLM environment. Set `GPU_UUID` to the selected device, `REVISION` to the model commit, and `BATCH` to 1 or 8. Use a driver-compatible pinned release whose `vllm serve --help` lists these options. Record the actual command and save the server log.

   ~~~bash
   export GPU_UUID REVISION BATCH
   export MODEL=Qwen/Qwen2.5-0.5B-Instruct
   mkdir -p gpu-results
   CUDA_VISIBLE_DEVICES="$GPU_UUID" vllm serve "$MODEL" --revision "$REVISION" \
     --tokenizer-revision "$REVISION" --host 127.0.0.1 --port 8000 \
     --dtype float16 --max-model-len 4096 --max-num-batched-tokens 2048 \
     --max-num-seqs "$BATCH" --no-enable-prefix-caching \
     2>&1 | tee "gpu-results/server-${BATCH}-$(date -u +%Y%m%dT%H%M%SZ).log"
   ~~~

3. From a second shell on the GPU host, set the same `MODEL`, `GPU_UUID` and `BATCH`. Set `HOURLY` to the billed rate in your chosen currency. Wait for `curl -fsS http://127.0.0.1:8000/health` and inspect `/metrics` for all three gauges. Run a pilot at batch limit 8 and concurrency 8. Start with 128 requests. If the quickest case yields fewer than five loaded samples, raise the count and use that new count for **every** measured case. Aim for at least ten seconds of measured work in the quickest case. If the slowest case times out, reduce the shared count and repeat the pilot. If one count cannot satisfy both bounds, report the grid as inconclusive.

   ~~~bash
   export MODEL=Qwen/Qwen2.5-0.5B-Instruct
   export COUNT=128
   export PYTHONPATH="$PWD/serve/src"
   timeout --kill-after=5s 180s python3 -m serve.gpu_bench \
     --model "$MODEL" --device "$GPU_UUID" --batch-limit 8 \
     --concurrency 8 --count "$COUNT" --hourly "$HOURLY" \
     --output gpu-results/pilot.json
   ~~~

   Once you pick the count, use it for both rounds. For each server setting, run the two cases below.

   ~~~bash
   export ROUND=1
   for concurrency in 1 8; do
     timeout --kill-after=5s 180s python3 -m serve.gpu_bench \
       --model "$MODEL" --device "$GPU_UUID" --batch-limit "$BATCH" \
       --concurrency "$concurrency" --count "$COUNT" --hourly "$HOURLY" \
       --output "gpu-results/b${BATCH}-c${concurrency}-r${ROUND}.json" || break
   done
   ~~~

   Use a fresh output path for each pilot attempt. If the outer timeout fires, retain the server log and record that the case exceeded the budget. Finish both concurrency settings for each batch limit. Repeat with the batch-limit order and concurrency order reversed, using `ROUND=2` and `for concurrency in 8 1`. This small repeated grid is diagnostic. Lesson 08's longer repeated-run protocol applies to a capacity or release claim.

4. Run the frozen quality prompts once at each server setting, outside the timed cases. Copy the JSON to `gpu/quality-set.json` and use the same rubric from lesson 08. Save the raw answers and errors before scoring them.

   ~~~bash
   MODEL="$MODEL" PYTHONPATH="$PWD/serve/src" python3 - <<'PY' > "gpu-results/quality-b${BATCH}.jsonl"
   import json
   import os
   from pathlib import Path
   from serve.stream import chat

   for case in json.loads(Path("gpu/quality-set.json").read_text()):
       answer = chat("http://127.0.0.1:8000", case["prompt"], model=os.environ["MODEL"])
       print(json.dumps({**case, "answer": answer.text, "error": answer.error}))
   PY
   ~~~

5. Compare the rows for median GPU utilisation, peak device memory, peak KV fraction, peak running and waiting requests, p95 time to first content, completed tokens per second and cost per million completed output tokens. Report the fraction that completed, including errors and timeouts in the denominator. If 8 concurrent clients still produce only one running request, check the batch setting and waiting gauge before claiming the larger batch ran. Explain whether the cheapest case meets the quality and latency targets you set before looking at results. A zero-token case has no finite cost per million. Compare GPU and CPU only with the same model and precision, or label a Q4 GGUF versus FP16 result as a combined engine-and-precision change.

Copy the JSON and logs off the host, record total billed time, and stop or destroy the rental. Keep the transfer results, quality answers and four-case results together. The existing CPU gate checks the client and the gauge parser. Hardware measurements and the rental bill come from your run.

## What you can check without a GPU

Before you pay for a GPU, check everything that doesn't need one, so the paid hour isn't spent fixing typos. NVIDIA publishes its CUDA compiler as Python wheels, so you can install it without a GPU and without admin rights:

~~~bash
uv venv --python 3.12 .cuda-tools
uv pip install --python .cuda-tools/bin/python nvidia-cuda-nvcc==13.5.37 nvidia-cuda-runtime==13.5.37
NVCC=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/nvcc
$NVCC --version | tail -2
$NVCC -O2 gpu/add.cu -o gpu/add && ./gpu/add
~~~

~~~text
Cuda compilation tools, release 13.5, V13.5.37
Build cuda_13.5.r13.5/compiler.39125733_0
CUDA driver version is insufficient for CUDA runtime version
~~~

The kernel compiles. Running it fails at the first CUDA call, and the `CHECK` macro reports why and exits with status 1, instead of carrying on and checking answers that were never computed. That's the error path working. (The CUDA 12 wheel, `nvidia-cuda-nvcc-cu12`, contains only `ptxas`, not `nvcc`; use the CUDA 13 one.)

Now the Break it without a GPU: delete `if(i<n)` and compile again. It compiles without a warning. The compiler can't know the last block is partial, which is exactly why the step runs `compute-sanitizer` on real hardware. Put the guard back.

The timing script refuses rather than inventing numbers:

~~~bash
cd serve && uv run python ../gpu/capture.py
~~~

~~~text
not measured: CUDA device unavailable
~~~

This proves the code compiles and that both programs fail cleanly without a GPU. It proves nothing about correctness or speed on one: those need the run above, on real hardware.

**Done when:** the kernel passes sanitizer, transfer and matmul parity pass, the repeated timing records exist, the vLLM grid has usable samples and reports failures, throughput, quality and cost, and the instance is destroyed. Until those artifacts exist, lesson 13 remains **not measured**, never an expected numerical output invented from a spec sheet.

<!-- run: cd serve && uv run ruff format --check . && uv run ruff check . && uv run pytest -q -->
