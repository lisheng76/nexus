"""Pure-Python Qwen2 byte-level BPE tokenizer for CosyVoice2 (no transformers/tokenizers needed)."""
import json
import os
from functools import lru_cache

import regex as re

PRETOKENIZE_REGEX = r"""(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"""


def bytes_to_unicode():
    bs = list(range(33, 127)) + list(range(161, 173)) + list(range(174, 256))
    cs = bs[:]
    n = 0
    for b in range(2**8):
        if b not in bs:
            bs.append(b)
            cs.append(2**8 + n)
            n += 1
    cs = [chr(n) for n in cs]
    return dict(zip(bs, cs))


def get_pairs(word):
    pairs = set()
    prev_char = word[0]
    for char in word[1:]:
        pairs.add((prev_char, char))
        prev_char = char
    return pairs


class CosyVoice2Tokenizer:
    def __init__(self, token_path, skip_special_tokens=True):
        self.skip_special_tokens = skip_special_tokens
        vocab_path = os.path.join(token_path, "vocab.json")
        merges_path = os.path.join(token_path, "merges.txt")
        config_path = os.path.join(token_path, "tokenizer_config.json")
        with open(vocab_path, encoding="utf-8") as f:
            self.encoder = json.load(f)
        self.decoder = {v: k for k, v in self.encoder.items()}
        self.byte_encoder = bytes_to_unicode()
        self.byte_decoder = {v: k for k, v in self.byte_encoder.items()}
        merges = []
        with open(merges_path, encoding="utf-8") as f:
            for i, line in enumerate(f):
                line = line.strip()
                if (i == 0 and line.startswith("#version:")) or not line:
                    continue
                merges.append(tuple(line.split()))
        self.bpe_ranks = dict(zip(merges, range(len(merges))))
        self.cache = {}
        self.pat = re.compile(PRETOKENIZE_REGEX)
        self.token_to_id = dict(self.encoder)
        self.id_to_token = dict(self.decoder)
        added = {}
        if os.path.exists(config_path):
            try:
                cfg = json.load(open(config_path, encoding="utf-8"))
                for id_str, info in (cfg.get("added_tokens_decoder") or {}).items():
                    tok = info.get("content") if isinstance(info, dict) else None
                    if tok:
                        added[int(id_str)] = tok
            except Exception:
                added = {}
        for i, tok in added.items():
            self.token_to_id[tok] = i
            self.id_to_token[i] = tok
        special_tokens = {
            'eos_token': '<|endoftext|>',
            'pad_token': '<|endoftext|>',
            'additional_special_tokens': [
                '<|im_start|>', '<|im_end|>', '<|endofprompt|>',
                '[breath]', '<strong>', '</strong>', '[noise]',
                '[laughter]', '[cough]', '[clucking]', '[accent]',
                '[quick_breath]',
                "<laughter>", "</laughter>",
                "[hissing]", "[sigh]", "[vocalized-noise]",
                "[lipsmack]", "[mn]"
            ]
        }
        next_id = max(self.id_to_token) + 1 if self.id_to_token else 0
        for tok in ['<|endoftext|>', '<|im_start|>', '<|im_end|>'] + special_tokens['additional_special_tokens']:
            if tok not in self.token_to_id:
                self.token_to_id[tok] = next_id
                self.id_to_token[next_id] = tok
                next_id += 1
        self.special_ids = set(self.token_to_id[t] for t in ['<|endoftext|>', '<|im_start|>', '<|im_end|>'] + special_tokens['additional_special_tokens'])
        self.special_pattern = re.compile("(" + "|".join(re.escape(t) for t in sorted(
            ['<|endoftext|>', '<|im_start|>', '<|im_end|>'] + special_tokens['additional_special_tokens'], key=len, reverse=True)) + ")")

    def bpe(self, token):
        if token in self.cache:
            return self.cache[token]
        word = tuple(token)
        pairs = get_pairs(word)
        if not pairs:
            return token
        while True:
            bigram = min(pairs, key=lambda pair: self.bpe_ranks.get(pair, float("inf")))
            if bigram not in self.bpe_ranks:
                break
            first, second = bigram
            new_word = []
            i = 0
            while i < len(word):
                try:
                    j = word.index(first, i)
                except ValueError:
                    new_word.extend(word[i:])
                    break
                new_word.extend(word[i:j])
                i = j
                if word[i] == first and i < len(word) - 1 and word[i + 1] == second:
                    new_word.append(first + second)
                    i += 2
                else:
                    new_word.append(word[i])
                    i += 1
            word = tuple(new_word)
            if len(word) == 1:
                break
            pairs = get_pairs(word)
        result = " ".join(word)
        self.cache[token] = result
        return result

    def _encode_plain(self, text):
        ids = []
        for piece in self.pat.findall(text):
            encoded = "".join(self.byte_encoder[b] for b in piece.encode("utf-8"))
            for bpe_token in self.bpe(encoded).split(" "):
                token_id = self.encoder.get(bpe_token)
                if token_id is not None:
                    ids.append(token_id)
        return ids

    def encode(self, text, **kwargs):
        if not text:
            return []
        ids = []
        for part in self.special_pattern.split(text):
            if not part:
                continue
            if part in self.token_to_id:
                ids.append(self.token_to_id[part])
            else:
                ids.extend(self._encode_plain(part))
        return ids

    def decode(self, tokens, skip_special_tokens=None):
        skip = self.skip_special_tokens if skip_special_tokens is None else skip_special_tokens
        pieces = []
        for i in tokens:
            i = int(i)
            if skip and i in self.special_ids:
                continue
            tok = self.id_to_token.get(i)
            if tok is not None:
                pieces.append(tok)
        text = "".join(pieces)
        data = bytearray(self.byte_decoder[c] for c in text if c in self.byte_decoder)
        return data.decode("utf-8", errors="replace")


class CosyVoice3Tokenizer(CosyVoice2Tokenizer):
    pass


@lru_cache(maxsize=None)
def get_qwen_tokenizer(token_path: str, skip_special_tokens: bool, version: str = "cosyvoice2"):
    if version == "cosyvoice2":
        return CosyVoice2Tokenizer(token_path=token_path, skip_special_tokens=skip_special_tokens)
    if version == "cosyvoice3":
        return CosyVoice3Tokenizer(token_path=token_path, skip_special_tokens=skip_special_tokens)
    raise ValueError(version)
