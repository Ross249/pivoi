"""Export the upstream SUM checkpoint with an ONNX Scan for the selective state-space recurrence."""

import argparse
import gzip
import hashlib
import importlib
import os
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper


CHECKPOINT_SHA256 = "8640fde3e29c34c5ef262ad9bb949c2587c9164fe0d94d52357bd3129dd6e195"


def build_selective_scan():
    import torch

    @torch.jit.script
    def reference_scan(u, delta, a, b, c, d, bias):
        batch, length = u.size(0), u.size(2)
        groups, states = b.size(1), b.size(2)
        u = u.reshape(batch, groups, -1, length)
        dt = torch.nn.functional.softplus(delta + bias.view(1, -1, 1)).reshape_as(u)
        a = a.reshape(1, groups, -1, states)
        d = d.reshape(1, groups, -1)
        memory = torch.zeros_like(a)
        outputs = torch.jit.annotate(list[torch.Tensor], [])
        for t in range(length):
            step = dt[:, :, :, t]
            value = u[:, :, :, t]
            memory = torch.exp(step.unsqueeze(-1) * a) * memory + (step * value).unsqueeze(-1) * b[:, :, :, t].unsqueeze(2)
            outputs.append(torch.sum(memory * c[:, :, :, t].unsqueeze(2), dim=-1) + d * value)
        return torch.stack(outputs, dim=-1).reshape(batch, -1, length)

    class ExportScan(torch.autograd.Function):
        @staticmethod
        def forward(ctx, u, delta, a, b, c, d, bias):
            return torch.zeros_like(u)

        @staticmethod
        def symbolic(graph, u, delta, a, b, c, d, bias):
            return graph.op("pivoi_export::SelectiveScan", u, delta, a, b, c, d, bias).setType(u.type())

    def selective_scan(u, delta, a, b, c, d, *, z, delta_bias, delta_softplus, return_last_state):
        if z is not None or not delta_softplus or return_last_state:
            raise ValueError("Unexpected selective scan signature in this SUM revision")
        fn = ExportScan.apply if torch.onnx.is_in_onnx_export() else reference_scan
        return fn(u, delta, a, b, c, d, delta_bias)

    return selective_scan


def lower_scan(node, index):
    prefix = f"sum_scan_{index}/"
    nodes, initializers = [], []
    u, delta, a, b, c, d, bias = node.input

    def constant(name, values):
        key = prefix + name
        initializers.append(numpy_helper.from_array(np.asarray(values, dtype=np.int64), key))
        return key

    def op(kind, inputs, name, **attrs):
        key = prefix + name
        nodes.append(helper.make_node(kind, inputs, [key], name=key, **attrs))
        return key

    original = op("Shape", [u], "original")
    time_axis = constant("axis_2", [2])
    length = op("Gather", [original, time_axis], "length")
    state_count = op("Gather", [op("Shape", [b], "bshape"), time_axis], "states")
    block = constant("group_dims", [1, 4, -1])
    matrix_shape = op("Concat", [block, state_count], "matrix_shape", axis=0)
    series_shape = op("Concat", [block, length], "series_shape", axis=0)
    a_group = op("Reshape", [a, matrix_shape], "a")
    d_group = op("Reshape", [d, block], "d")
    u_group = op("Reshape", [u, series_shape], "u")
    bias3 = op("Reshape", [bias, constant("bias_dims", [1, -1, 1])], "bias")
    steps = op("Softplus", [op("Add", [delta, bias3], "biased_delta")], "steps")
    delta_group = op("Reshape", [steps, series_shape], "delta")
    initial = op("ConstantOfShape", [op("Shape", [a_group], "initial_shape")], "initial")
    axis3 = constant("axis_3", [3])
    body = []

    def body_op(kind, inputs, name, **attrs):
        key = prefix + "step/" + name
        body.append(helper.make_node(kind, inputs, [key], **attrs))
        return key

    def var(name, shape):
        return helper.make_tensor_value_info(prefix + "step/" + name, TensorProto.FLOAT, shape)

    channels = "channels"
    states = "states"
    full = [1, 4, channels, states]
    inputs = [var("previous", full), var("value", [1, 4, channels]), var("dt", [1, 4, channels]),
              var("b", [1, 4, states]), var("c", [1, 4, states])]
    previous, value, dt, bt, ct = (item.name for item in inputs)
    dt4 = body_op("Unsqueeze", [dt, axis3], "dt4")
    decay = body_op("Exp", [body_op("Mul", [dt4, a_group], "exponent")], "decay")
    old = body_op("Mul", [decay, previous], "old")
    drive = body_op("Unsqueeze", [body_op("Mul", [dt, value], "input"), axis3], "drive")
    b4 = body_op("Unsqueeze", [bt, time_axis], "b4")
    memory = body_op("Add", [old, body_op("Mul", [drive, b4], "increment")], "memory")
    c4 = body_op("Unsqueeze", [ct, time_axis], "c4")
    readout = body_op("ReduceSum", [body_op("Mul", [memory, c4], "weighted"), axis3], "readout", keepdims=0)
    body_op("Add", [readout, body_op("Mul", [d_group, value], "skip")], "output")
    loop = helper.make_graph(body, prefix + "recurrence", inputs, [var("memory", full), var("output", [1, 4, channels])])
    grouped_output = prefix + "sequence"
    nodes.append(helper.make_node("Scan", [initial, u_group, delta_group, b, c], [prefix + "last", grouped_output],
                                  body=loop, num_scan_inputs=4, scan_input_axes=[3, 3, 3, 3], scan_output_axes=[3]))
    nodes.append(helper.make_node("Reshape", [grouped_output, original], list(node.output)))
    return nodes, initializers


def quantize_hybrid(graph, block_size=32, matmul_int8_threshold=500_000):
    model_graph = graph.graph
    initializers = {item.name: item for item in model_graph.initializer}
    consumers = {}
    for node in model_graph.node:
        for name in node.input:
            consumers.setdefault(name, []).append(node)
    if not any(opset.domain == "com.microsoft" for opset in graph.opset_import):
        opset = graph.opset_import.add()
        opset.domain = "com.microsoft"
        opset.version = 1

    replaced = set()
    updated_initializers, prefix_nodes, translated = [], [], []

    def quantize_int8(name, values, axis):
        reduce_axes = tuple(index for index in range(values.ndim) if index != axis)
        scale = np.max(np.abs(values), axis=reduce_axes) / 127.0
        scale = np.where(scale > 0, scale, 1.0).astype(np.float32)
        broadcast = tuple(slice(None) if index == axis else None for index in range(values.ndim))
        quantized = np.clip(np.rint(values / scale[broadcast]), -127, 127).astype(np.int8)
        updated_initializers.append(numpy_helper.from_array(quantized, name + "/q8"))
        updated_initializers.append(numpy_helper.from_array(scale, name + "/s8"))
        updated_initializers.append(numpy_helper.from_array(np.zeros_like(scale, dtype=np.int8), name + "/z8"))
        prefix_nodes.append(helper.make_node(
            "DequantizeLinear", [name + "/q8", name + "/s8", name + "/z8"], [name], axis=axis,
        ))

    for node in model_graph.node:
        if node.op_type == "MatMul" and len(node.input) == 2 and node.input[1] in initializers:
            tensor = initializers[node.input[1]]
            values = numpy_helper.to_array(tensor)
            if tensor.data_type == TensorProto.FLOAT and values.ndim == 2 and len(consumers[tensor.name]) == 1:
                if values.size >= matmul_int8_threshold:
                    k_dim, n_dim = values.shape
                    blocks_per_col = (k_dim + block_size - 1) // block_size
                    padding = blocks_per_col * block_size - k_dim
                    weights = values.T.astype(np.float32)
                    if padding:
                        weights = np.pad(weights, ((0, 0), (0, padding)))
                    blocks = weights.reshape(n_dim, blocks_per_col, block_size)
                    scale = np.max(np.abs(blocks), axis=2, keepdims=True) / 7.0
                    safe = np.where(scale > 0, scale, 1.0)
                    quantized = np.clip(np.rint(blocks / safe) + 8, 0, 15).astype(np.uint8)
                    packed = (quantized[:, :, 0::2] | (quantized[:, :, 1::2] << 4)).astype(np.uint8)
                    prefix = tensor.name + "/nb4_"
                    updated_initializers.append(numpy_helper.from_array(packed, prefix + "B"))
                    updated_initializers.append(
                        numpy_helper.from_array(scale.reshape(n_dim * blocks_per_col).astype(np.float32), prefix + "S")
                    )
                    translated.append(helper.make_node(
                        "MatMulNBits", [node.input[0], prefix + "B", prefix + "S"], list(node.output),
                        name=node.name + "_nb4", domain="com.microsoft",
                        K=int(k_dim), N=int(n_dim), bits=4, block_size=int(block_size),
                    ))
                    replaced.add(tensor.name)
                    continue
                if values.size >= 4096:
                    quantize_int8(tensor.name, values, axis=1)
                    replaced.add(tensor.name)
        translated.append(node)

    for tensor in model_graph.initializer:
        if tensor.name in replaced:
            continue
        if tensor.data_type != TensorProto.FLOAT:
            updated_initializers.append(tensor)
            continue
        values = numpy_helper.to_array(tensor)
        ops = {node.op_type for node in consumers.get(tensor.name, [])}
        if "Einsum" in ops and values.size >= 4096:
            quantize_int8(tensor.name, values, axis=0)
        elif "Exp" in ops and values.size >= 4096:
            updated_initializers.append(numpy_helper.from_array(values.astype(np.float16), tensor.name + "/fp16"))
            prefix_nodes.append(helper.make_node("Cast", [tensor.name + "/fp16"], [tensor.name], to=TensorProto.FLOAT))
        else:
            updated_initializers.append(tensor)

    model_graph.ClearField("node")
    model_graph.node.extend(prefix_nodes + translated)
    model_graph.ClearField("initializer")
    model_graph.initializer.extend(updated_initializers)
    helper.set_model_props(graph, {
        **{prop.key: prop.value for prop in graph.metadata_props},
        "quantization": f"hybrid-nb4g{block_size}-mm8-ein8-exp16",
    })
    return graph


def write_gzip(source, destination):
    with source.open("rb") as src, gzip.GzipFile(destination, "wb", compresslevel=9, mtime=0) as dst:
        while chunk := src.read(1024 * 1024):
            dst.write(chunk)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream", type=Path)
    parser.add_argument("--weights", type=Path)
    parser.add_argument("--quantize-input", type=Path, help="Quantize an already-exported FP32 SUM ONNX graph")
    parser.add_argument("--quantize", action="store_true", help="Apply hybrid <45 MB quantization to the exported graph")
    parser.add_argument("--gzip", action="store_true", help="Also write a deterministic .onnx.gz archive")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    if args.quantize_input is not None:
        graph = quantize_hybrid(onnx.load(args.quantize_input))
        onnx.save(graph, args.out)
        if args.gzip:
            write_gzip(args.out, args.out.with_suffix(".onnx.gz"))
        print(f"Quantized SUM graph to {args.out} ({args.out.stat().st_size} bytes)", flush=True)
        return
    if args.upstream is None or args.weights is None:
        parser.error("--upstream and --weights are required unless --quantize-input is provided")
    from safetensors.torch import load_file
    import torch
    with args.weights.open("rb") as weights:
        if hashlib.file_digest(weights, "sha256").hexdigest() != CHECKPOINT_SHA256:
            raise ValueError("Unexpected SUM checkpoint digest")
    sys.path.insert(0, str(args.upstream.resolve() / "net"))
    vmamba = importlib.import_module("models.vmamba")
    vmamba.selective_scan_fn = build_selective_scan()
    sum_model = importlib.import_module("models.SUM").SUM
    torch.set_num_threads(2)
    model = sum_model(depths=[2, 2, 27, 2], depths_decoder=[2, 2, 2, 1], drop_path_rate=0.3)
    model.load_state_dict(load_file(str(args.weights)), strict=True)
    model.eval()
    generator = torch.Generator().manual_seed(20261119)
    image = torch.randn(1, 3, 256, 256, generator=generator)
    condition = torch.tensor([[0., 0., 0., 1.]])
    with tempfile.TemporaryDirectory(dir=args.out.parent) as staging, torch.inference_mode():
        temporary = Path(staging) / "sum.onnx"
        torch.onnx.export(model, (image, condition), str(temporary), opset_version=17, do_constant_folding=True,
                          input_names=["image", "condition"], output_names=["saliency"], custom_opsets={"pivoi_export": 1})
        graph = onnx.load(temporary)
        translated, scans = [], 0
        for node in graph.graph.node:
            if node.domain == "pivoi_export" and node.op_type == "SelectiveScan":
                nodes, initializers = lower_scan(node, scans)
                translated.extend(nodes)
                graph.graph.initializer.extend(initializers)
                scans += 1
            else:
                translated.append(node)
        if scans == 0:
            raise ValueError("No selective state-space layers found")
        graph.graph.ClearField("node")
        graph.graph.node.extend(translated)
        for opset in list(graph.opset_import):
            if opset.domain == "pivoi_export":
                graph.opset_import.remove(opset)
        helper.set_model_props(graph, {"model": "SUM", "checkpoint_sha256": CHECKPOINT_SHA256,
            "source_revision": "03b6eb88f35a71e9106e895014bdd8ff526d947e", "ui_condition": "3"})
        onnx.checker.check_model(graph)
        if args.quantize:
            graph = quantize_hybrid(graph)
        onnx.save(graph, temporary)
        reference = model(image, condition).numpy().astype("<f4")
        image.numpy().astype("<f4").tofile(args.out.with_suffix(".input.f32"))
        reference.tofile(args.out.with_suffix(".reference.f32"))
        os.replace(temporary, args.out)
        if args.gzip:
            write_gzip(args.out, args.out.with_suffix(".onnx.gz"))
        print(f"Exported {scans} SUM selective scan layers to {args.out}", flush=True)


if __name__ == "__main__":
    main()
