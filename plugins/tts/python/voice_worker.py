#!/usr/bin/env python3
"""Persistent local voice worker for Nexus (faster-whisper / SenseVoice / CosyVoice)."""
import argparse
import json
import os
import re
import sys
import traceback
import wave

from sentencepiece_fallback import install_sentencepiece_fallback


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def strip_sensevoice_tags(text):
    text = re.sub(r"<\|[^|]+\|>", "", str(text or ""))
    return text.strip()


def to_simplified(text):
    """Convert Traditional Chinese output (common with Whisper) to Simplified Chinese."""
    value = str(text or "")
    if not value:
        return value
    try:
        from zhconv import convert
        return convert(value, "zh-cn")
    except Exception:
        try:
            from opencc import OpenCC
            return OpenCC("t2s").convert(value)
        except Exception:
            return value


def write_wav_from_tensor(tensor, path, sample_rate=22050):
    sample_rate = int(sample_rate or 22050)
    try:
        import soundfile as sf
        import numpy as np
        arr = tensor
        if hasattr(arr, "detach"):
            arr = arr.detach().cpu().numpy()
        arr = np.asarray(arr, dtype="float32").reshape(-1)
        sf.write(path, arr, sample_rate)
        return
    except Exception:
        pass
    import numpy as np
    arr = tensor
    if hasattr(arr, "detach"):
        arr = arr.detach().cpu().numpy()
    arr = np.asarray(arr, dtype="float32").reshape(-1)
    arr = np.clip(arr, -1.0, 1.0)
    pcm = (arr * 32767.0).astype("int16")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm.tobytes())


class FasterWhisperEngine:
    def __init__(self, model_path):
        from faster_whisper import WhisperModel
        self.model_path = model_path if os.path.isdir(model_path) else os.path.basename(model_path.rstrip("/\\"))
        self.model = WhisperModel(self.model_path, device="cpu", compute_type="int8")

    def warmup(self):
        pass

    def transcribe(self, audio_path, language=""):
        lang = (language or "").strip() or None
        kwargs = {
            "language": lang,
            "beam_size": 1,
            "vad_filter": False,
            "condition_on_previous_text": False,
        }
        if lang and lang.lower().startswith("zh"):
            kwargs["initial_prompt"] = "以下是普通话的句子，请使用简体中文输出。"
        segments, _info = self.model.transcribe(audio_path, **kwargs)
        parts = []
        for seg in segments:
            text = getattr(seg, "text", "")
            if text:
                parts.append(str(text))
        return to_simplified("".join(parts).strip())

    def synthesize(self, text, voice, out_path):
        raise RuntimeError("faster-whisper does not support speech synthesis")


class SenseVoiceEngine:
    def __init__(self, model_path):
        install_sentencepiece_fallback()
        from funasr import AutoModel
        self.model = AutoModel(model=model_path, trust_remote_code=False, disable_update=True, device="cpu")

    def warmup(self):
        pass

    def transcribe(self, audio_path, language=""):
        lang = (language or "auto").strip() or "auto"
        res = self.model.generate(input=audio_path, cache={}, language=lang, use_itn=True, batch_size_s=60)
        if isinstance(res, list) and res:
            first = res[0]
            if isinstance(first, dict):
                return to_simplified(strip_sensevoice_tags(first.get("text", "")))
            return to_simplified(strip_sensevoice_tags(first))
        if isinstance(res, str):
            return to_simplified(strip_sensevoice_tags(res))
        return ""

    def synthesize(self, text, voice, out_path):
        raise RuntimeError("SenseVoice does not support speech synthesis")


COSYVOICE_PROMPTS = {
    "中文女": ("zh_female.wav", "希望你以后能够做的比我还好呦。"),
    "中文男": ("zh_male.wav", "希望你以后能够做的比我还好呦。"),
    "英文女": ("en_female.wav", "I hope you can do even better than me in the future."),
    "英文男": ("en_male.wav", "I hope you can do even better than me in the future."),
    "日语男": ("ja_male.wav", "これからも、私よりもっと上手になってください。"),
    "粤语女": ("yue_female.wav", "希望你以後做得比我仲好。"),
}


class CosyVoiceEngine:
    def __init__(self, model_path):
        os.environ.setdefault("NEXUS_COSYVOICE_FLOW_STEPS", "5")
        try:
            import torch
            torch.set_num_threads(max(1, min(4, os.cpu_count() or 4)))
        except Exception:
            pass
        repo_dir = os.environ.get("NEXUS_COSYVOICE_DIR", "")
        if repo_dir:
            sys.path.insert(0, repo_dir)
            third_party = os.path.join(repo_dir, "third_party", "Matcha-TTS")
            if os.path.isdir(third_party):
                sys.path.insert(0, third_party)
        try:
            from cosyvoice.cli.cosyvoice import AutoModel
        except Exception as e:
            raise RuntimeError("CosyVoice Python 环境不可用：" + str(e))
        try:
            self.model = AutoModel(model_dir=model_path, load_trt=False, load_vllm=False, fp16=False)
        except TypeError:
            self.model = AutoModel(model_dir=model_path)
        self.sample_rate = int(getattr(self.model, "sample_rate", 24000) or 24000)
        self.prepared_voices = set()
        self.asset_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cosyvoice_assets")

    def warmup(self):
        pass

    def transcribe(self, audio_path, language=""):
        raise RuntimeError("CosyVoice does not support speech recognition")

    def _voice_prompt(self, voice):
        name = (voice or "中文女").strip()
        if name not in COSYVOICE_PROMPTS:
            name = "中文女"
        wav_name, prompt_text = COSYVOICE_PROMPTS[name]
        return name, os.path.join(self.asset_dir, wav_name), prompt_text

    def synthesize(self, text, voice, out_path):
        name, prompt_wav, prompt_text = self._voice_prompt(voice)
        spk_id = "nexus_" + name
        if hasattr(self.model, "add_zero_shot_spk") and spk_id not in self.prepared_voices:
            try:
                self.model.add_zero_shot_spk(prompt_text, prompt_wav, spk_id)
                self.prepared_voices.add(spk_id)
            except Exception:
                pass
        if hasattr(self.model, "inference_zero_shot"):
            if spk_id in self.prepared_voices:
                gen = self.model.inference_zero_shot(text, "", "", zero_shot_spk_id=spk_id, stream=False)
            else:
                gen = self.model.inference_zero_shot(text, prompt_text, prompt_wav, stream=False)
        elif hasattr(self.model, "inference_sft"):
            gen = self.model.inference_sft(text, name, stream=False)
        else:
            raise RuntimeError("CosyVoice model has no supported inference method")
        chunks = []
        for item in gen:
            speech = item.get("tts_speech") if isinstance(item, dict) else None
            if speech is not None:
                chunks.append(speech)
        if not chunks:
            raise RuntimeError("CosyVoice produced no audio")
        import torch
        speech = torch.cat(chunks, dim=1) if len(chunks) > 1 else chunks[0]
        write_wav_from_tensor(speech, out_path, self.sample_rate)


def build_engine(name, model_path):
    engine = (name or "").strip().lower()
    if engine == "faster-whisper":
        return FasterWhisperEngine(model_path)
    if engine == "sensevoice":
        return SenseVoiceEngine(model_path)
    if engine == "cosyvoice":
        return CosyVoiceEngine(model_path)
    raise RuntimeError(f"Unknown engine: {name}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("serve", nargs="?")
    ap.add_argument("--engine", required=True)
    ap.add_argument("--model", required=True)
    args = ap.parse_args()
    try:
        engine = build_engine(args.engine, args.model)
        emit({"ready": True, "engine": args.engine})
    except Exception as e:
        emit({"ready": False, "engine": args.engine, "error": str(e)})
        return 1
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = 0
        try:
            req = json.loads(line)
            req_id = req.get("id", 0)
            action = req.get("action", "")
            if action == "ping":
                emit({"id": req_id, "ok": True, "pong": True})
            elif action == "shutdown":
                emit({"id": req_id, "ok": True})
                break
            elif action == "transcribe":
                text = engine.transcribe(str(req.get("audioPath", "")), str(req.get("language", "")))
                emit({"id": req_id, "ok": True, "text": text})
            elif action == "synthesize":
                out_path = str(req.get("audioPath", ""))
                engine.synthesize(str(req.get("text", "")), str(req.get("voice", "")), out_path)
                emit({"id": req_id, "ok": True, "audioPath": out_path})
            else:
                emit({"id": req_id, "ok": False, "error": f"Unknown action: {action}"})
        except Exception as e:
            emit({"id": req_id, "ok": False, "error": str(e), "trace": traceback.format_exc(limit=4)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
