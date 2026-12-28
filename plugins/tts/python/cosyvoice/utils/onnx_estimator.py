"""Run the CosyVoice flow decoder estimator with ONNX Runtime on CPU.

The PyTorch transformer estimator is very slow on some CPU/Android builds. The
CosyVoice2 snapshot already ships flow.decoder.estimator.fp32.onnx, so we can
swap the estimator module for an ONNX Runtime wrapper while keeping the rest of
the flow matching pipeline unchanged.
"""
import os

import torch


class OnnxFlowEstimator(torch.nn.Module):
    def __init__(self, onnx_path):
        super().__init__()
        import onnxruntime as ort
        so = ort.SessionOptions()
        try:
            so.intra_op_num_threads = max(1, min(4, int(os.environ.get("NEXUS_COSYVOICE_ORT_THREADS", "4") or 4)))
        except Exception:
            pass
        self.session = ort.InferenceSession(onnx_path, sess_options=so, providers=["CPUExecutionProvider"])
        self.input_names = [i.name for i in self.session.get_inputs()]
        self.output_names = [o.name for o in self.session.get_outputs()]

    def forward(self, x, mask, mu, t, spks=None, cond=None, streaming=False):
        feeds = {
            "x": x.detach().float().cpu().numpy(),
            "mask": mask.detach().float().cpu().numpy(),
            "mu": mu.detach().float().cpu().numpy(),
            "t": t.detach().float().cpu().numpy(),
            "spks": spks.detach().float().cpu().numpy(),
            "cond": cond.detach().float().cpu().numpy(),
        }
        out = self.session.run(self.output_names, {name: feeds[name] for name in self.input_names})[0]
        return torch.from_numpy(out).to(device=x.device, dtype=x.dtype)


def maybe_use_onnx_flow_estimator(model, onnx_path):
    if not onnx_path or not os.path.isfile(onnx_path):
        return False
    if os.environ.get("NEXUS_COSYVOICE_FLOW_ONNX", "1").strip().lower() in ("0", "false", "no", "off"):
        return False
    model.flow.decoder.estimator = OnnxFlowEstimator(onnx_path)
    return True
