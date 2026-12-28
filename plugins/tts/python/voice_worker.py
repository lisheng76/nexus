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


def write_wav_from_tensor(tensor, path):
    try:
        import soundfile as sf
        import numpy as np
        arr = tensor
        if hasattr(arr, "detach"):
            arr = arr.detach().cpu().numpy()
        arr = np.asarray(arr, dtype="float32").reshape(-1)
        sf.write(path, arr, 22050)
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
        w.setframerate(22050)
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


class CosyVoiceEngine:
    def __init__(self, model_path):
        repo_dir = os.environ.get("NEXUS_COSYVOICE_DIR", "")
        if repo_dir:
            sys.path.insert(0, repo_dir)
            third_party = os.path.join(repo_dir, "third_party", "Matcha-TTS")
            if os.path.isdir(third_party):
                sys.path.insert(0, third_party)
        self.model = None
        last_err = None
        for cls_name in ("CosyVoice2", "CosyVoice"):
            try:
                mod = __import__("cosyvoice.cli.cosyvoice", fromlist=[cls_name])
                cls = getattr(mod, cls_name)
                if cls_name == "CosyVoice2":
                    try:
                        self.model = cls(model_path, load_jit=False, load_trt=False, fp16=False)
                    except TypeError:
                        self.model = cls(model_path)
                else:
                    self.model = cls(model_path)
                break
            except Exception as e:
                last_err = e
        if self.model is None:
            raise RuntimeError(
                "CosyVoice Python 环境不可用：请安装 CosyVoice 依赖并设置 NEXUS_COSYVOICE_DIR；"
                + str(last_err)
            )

    def warmup(self):
        pass

    def transcribe(self, audio_path, language=""):
        raise RuntimeError("CosyVoice does not support speech recognition")

    def synthesize(self, text, voice, out_path):
        spk = (voice or "中文女").strip()
        gen = None
        if hasattr(self.model, "inference_sft"):
            try:
                gen = self.model.inference_sft(text, spk, stream=False)
            except TypeError:
                gen = self.model.inference_sft(text, spk)
        elif hasattr(self.model, "inference_zero_shot"):
            gen = self.model.inference_zero_shot(text, "", "", stream=False)
        if gen is None:
            raise RuntimeError("CosyVoice model has no supported inference method")
        wrote = False
        for item in gen:
            speech = item.get("tts_speech") if isinstance(item, dict) else None
            if speech is not None:
                write_wav_from_tensor(speech, out_path)
                wrote = True
                break
        if not wrote:
            raise RuntimeError("CosyVoice produced no audio")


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
