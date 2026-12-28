"""Audio helpers that work with soundfile + scipy/kaldi-native-fbank when torchaudio is unavailable."""
import math
import numpy as np
import torch


def load_wav(wav, target_sr, min_sr=16000):
    import soundfile as sf
    data, sample_rate = sf.read(wav, dtype="float32")
    speech = torch.from_numpy(np.asarray(data, dtype=np.float32))
    if speech.ndim == 1:
        speech = speech.unsqueeze(0)
    else:
        speech = speech.mean(dim=-1, keepdim=True).transpose(0, 1)
    if sample_rate != target_sr:
        assert sample_rate >= min_sr, f"wav sample rate {sample_rate} must be greater than {min_sr}"
        try:
            import torchaudio
            speech = torchaudio.transforms.Resample(orig_freq=sample_rate, new_freq=target_sr)(speech)
        except Exception:
            from scipy.signal import resample_poly
            g = math.gcd(int(sample_rate), int(target_sr))
            arr = resample_poly(speech.numpy(), int(target_sr) // g, int(sample_rate) // g, axis=-1)
            speech = torch.from_numpy(np.asarray(arr, dtype=np.float32))
    return speech


def kaldi_fbank(speech, num_mel_bins=80, dither=0.0, sample_frequency=16000):
    try:
        import torchaudio.compliance.kaldi as kaldi
        return kaldi.fbank(speech, num_mel_bins=num_mel_bins, dither=dither, sample_frequency=sample_frequency)
    except Exception:
        import kaldi_native_fbank as knf
        opts = knf.FbankOptions()
        opts.frame_opts.dither = float(dither)
        opts.frame_opts.samp_freq = float(sample_frequency)
        opts.mel_opts.num_bins = int(num_mel_bins)
        fb = knf.OnlineFbank(opts)
        arr = speech.squeeze(0).detach().cpu().numpy().astype(np.float32)
        fb.accept_waveform(float(sample_frequency), arr)
        fb.input_finished()
        rows = [fb.get_frame(i) for i in range(fb.num_frames_ready)]
        return torch.from_numpy(np.asarray(rows, dtype=np.float32))
