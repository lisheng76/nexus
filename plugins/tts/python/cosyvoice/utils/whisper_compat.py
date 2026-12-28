"""Whisper-compatible log-mel spectrogram without the openai-whisper package."""
import os
import numpy as np
import torch
import torch.nn.functional as F

N_FFT = 400
HOP_LENGTH = 160


def _mel_filters(device, n_mels):
    path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "assets", "mel_filters.npz")
    with np.load(path, allow_pickle=False) as f:
        return torch.from_numpy(f[f"mel_{n_mels}"]).to(device)


def log_mel_spectrogram(audio, n_mels=80, padding=0, device=None):
    if not torch.is_tensor(audio):
        if isinstance(audio, str):
            import soundfile as sf
            data, sr = sf.read(audio, dtype="float32")
            audio = torch.from_numpy(np.asarray(data, dtype=np.float32).reshape(-1))
        else:
            audio = torch.from_numpy(np.asarray(audio, dtype=np.float32))
    if device is not None:
        audio = audio.to(device)
    if padding > 0:
        audio = F.pad(audio, (0, padding))
    window = torch.hann_window(N_FFT).to(audio.device)
    stft = torch.stft(audio, N_FFT, HOP_LENGTH, window=window, return_complex=True)
    magnitudes = stft[..., :-1].abs() ** 2
    filters = _mel_filters(audio.device, n_mels)
    mel_spec = filters @ magnitudes
    log_spec = torch.clamp(mel_spec, min=1e-10).log10()
    log_spec = torch.maximum(log_spec, log_spec.max() - 8.0)
    log_spec = (log_spec + 4.0) / 4.0
    return log_spec
