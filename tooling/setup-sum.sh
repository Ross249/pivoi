#!/bin/sh
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
tools="$root/.cache/pivoi-tools"
models="$root/.cache/pivoi-models"
upstream="$tools/SUM"
revision=03b6eb88f35a71e9106e895014bdd8ff526d947e
weights="$models/sum.safetensors"
mkdir -p "$tools" "$models"
if [ ! -d "$upstream/.git" ]; then
  git init -q "$upstream"
  git -C "$upstream" remote add origin https://github.com/Arhosseini77/SUM.git
  git -C "$upstream" fetch --depth 1 origin "$revision"
  git -C "$upstream" checkout -q --detach FETCH_HEAD
fi
test "$(git -C "$upstream" rev-parse HEAD)" = "$revision"
git -C "$upstream" diff --quiet HEAD -- net
if [ ! -f "$weights" ]; then
  curl -fL --retry 3 'https://huggingface.co/safe-models/SUM/resolve/a9497afbd7f3e650c11dfeb13d970dd5466b102c/model.safetensors' -o "$weights.part"
  mv "$weights.part" "$weights"
fi
python_bin=${PIVOI_PYTHON:-python3.11}
venv="$tools/sum-export"
"$python_bin" -m venv "$venv"
if [ "$(uname -s)" = Linux ]; then
  "$venv/bin/python" -m pip install --index-url https://download.pytorch.org/whl/cpu torch==2.5.1 torchvision==0.20.1
else
  "$venv/bin/python" -m pip install torch==2.5.1 torchvision==0.20.1
fi
"$venv/bin/python" -m pip install timm==1.0.15 einops==0.8.1 safetensors==0.5.3 onnx==1.18.0 numpy==1.26.4 huggingface-hub==2.4.0
"$venv/bin/python" "$root/tooling/export-sum.py" --upstream "$upstream" --weights "$weights" --out "$models/sum-ui.onnx"
bun "$root/tooling/verify-sum.mjs" "$models/sum-ui.onnx"
