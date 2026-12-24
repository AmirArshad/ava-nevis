"""Ask ONNX Runtime whether its int8 products overflow on this processor."""
from __future__ import annotations

# One MatMulInteger: uint8 input a [4, 32], constant int8 weights [32, 32] of 127.
# The zero points have the shapes of an int8 Parakeet encoder. Made with onnx 1.24.0:
#   T, h, n = onnx.TensorProto, onnx.helper, onnx.numpy_helper.from_array
#   graph = h.make_graph(
#       [h.make_node('MatMulInteger', ['a', 'w', 'az', 'wz'], ['y'])], 'g',
#       [h.make_tensor_value_info('a', T.UINT8, [4, 32])],
#       [h.make_tensor_value_info('y', T.INT32, [4, 32])],
#       [n(np.full((32, 32), 127, np.int8), 'w'), n(np.array(128, np.uint8), 'az'),
#        n(np.zeros(32, np.int8), 'wz')])
#   h.make_model(graph, opset_imports=[h.make_opsetid('', 13)], ir_version=7,
#                producer_name='').SerializeToString()
_MODEL = (
    bytes.fromhex(
        '080712003a95090a200a01610a01770a02617a0a02777a120179220d4d61744d756c496e74656765'
        '721201672a8c080820082010034201774a8008')
    + b'\x7f' * (32 * 32)
    + bytes.fromhex(
        '2a0910024202617a4a01802a2a082010034202777a4a200000000000000000000000000000000000'
        '0000000000000000000000000000005a130a0161120e0a0c080212080a0208040a02082062130a01'
        '79120e0a0c080612080a0208040a02082042040a00100d')
)
# 32 products of (255 - 128) and 127. x64 without VNNI adds two raw products in 16
# bits, where 2 * 255 * 127 = 64770 is cut to 32767, and returns 4080 instead.
_EXACT = 32 * (255 - 128) * 127


def int8_products_are_exact(ort, sess_options) -> bool:
    """Run the built-in model once. The runtime decides, not a list of processors."""
    import numpy as np

    session = ort.InferenceSession(_MODEL, sess_options=sess_options, providers=['CPUExecutionProvider'])
    # A graph input and not a constant, so that the runtime cannot work it out beforehand.
    result = session.run(None, {'a': np.full((4, 32), 255, np.uint8)})[0]
    return np.array_equal(result, np.full((4, 32), _EXACT, np.int32))
