# Gate · C++ and CUDA for reading AI infrastructure

From your lab directory, after [lesson 08](../lessons/08-rmsnorm-as-a-pytorch-operator.md), run:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint, and `tools/lab` mounts it read-only (lesson 08, step 7). The gate builds `csrc/rms_norm_op.cpp` with `torch.utils.cpp_extension` into a temporary directory, using the lab's `.venv`. It needs only a CPU.

| Check | Passing result |
|---|---|
| Values | `torch.ops.lab.rms_norm` matches a float64 reference, rounded once to the input's dtype, within `torch.testing.assert_close`'s default tolerances. That's 144 cases: float32, float16 and bfloat16; six shapes from 1 × 1 to 64 × 8192; row-major, column-major, every-other-value and offset layouts; `eps` 1e-5 and 1e-6. Each input is unchanged afterwards. |
| Edges | The output is a new tensor. All-zero rows give zeros, not NaN. Zero rows give an empty result. One thread and four threads give identical results. |
| Errors | Six bad calls raise `RuntimeError`: a weight of the wrong length, a 2-D weight, mismatched dtypes, empty rows, an integer input, and a negative `eps`. |
| Negative control | A copy of your source with `x` in place of `x.contiguous()` fails the value checks, with exit status 42. |

The final `negative control` line confirms that the planted bug was caught. The GPU lessons (09–13) don't add checks here, because CI has no GPU. Their results come from one Google Colab session.
