"""Regenerate saliency-probe.onnx with onnx==1.18.0. CI only needs the binary."""

from pathlib import Path

import onnx

model = onnx.parser.parse_model("""
    <ir_version: 8, opset_import: ["" : 17]>
    saliency_probe (float[1,3,24,36] image, float[1,4] condition) => (float[24,36] saliency)
    <float[1,3,1,1] rgb = {1,2,3}, int64[2] plane = {24,36}, float[4,1] bias = {-1,-2,-4,12}>
    {
        projection = Conv(image, rgb)
        pixels = Reshape(projection, plane)
        shift = MatMul(condition, bias)
        saliency = Add(pixels, shift)
    }
""")
onnx.checker.check_model(model, full_check=True)
onnx.save(model, Path(__file__).with_name("saliency-probe.onnx"))
