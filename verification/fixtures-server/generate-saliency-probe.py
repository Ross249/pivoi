"""Regenerate the synthetic saliency probes with onnx==1.18.0. CI uses the binaries."""

from pathlib import Path

import onnx


def save_probe(filename, graph):
    model = onnx.parser.parse_model('<ir_version: 8, opset_import: ["" : 17]>\n' + graph)
    onnx.checker.check_model(model, full_check=True)
    onnx.save(model, Path(__file__).with_name(filename))


save_probe("saliency-probe.onnx", """
    saliency_probe (float[1,3,24,36] image, float[1,4] condition) => (float[24,36] saliency)
    <float[1,3,1,1] rgb = {1,2,3}, int64[2] plane = {24,36}, float[4,1] bias = {-1,-2,-4,12}>
    {
        projection = Conv(image, rgb)
        pixels = Reshape(projection, plane)
        shift = MatMul(condition, bias)
        saliency = Add(pixels, shift)
    }
""")

save_probe("saliency-invalid-image-only.onnx", """
    image_probe (float[1,3,24,36] screenshot) => (float[1,1,24,36] heatmap)
    <float[1,3,1,1] rgb = {1,2,3}, float[1] bias = {12}>
    {
        heatmap = Conv(screenshot, rgb, bias)
    }
""")
