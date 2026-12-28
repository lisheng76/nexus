"""Minimal pure-Python SentencePiece fallback for Android/Termux.

FunASR's SentencepiecesTokenizer imports sentencepiece at module import time and
constructs a SentencePieceProcessor. The real package is hard to build on
Android/Termux (native C++/CMake, no wheel). Model snapshots downloaded by
Nexus include ``tokens.json`` next to the ``.bpe.model`` file, so decoding can
be done from that vocabulary list without the native processor.
"""

import json
import os
import sys
import types


class SentencePieceProcessor:
    def __init__(self, model_file=None):
        self.model_file = ""
        self.tokens = []
        self._token_to_id = {}
        self._pieces_by_length = []
        if model_file:
            self.load(model_file)

    def load(self, model_file):
        self.model_file = str(model_file or "")
        self.tokens = []
        self._token_to_id = {}
        self._pieces_by_length = []
        vocab_path = os.path.join(os.path.dirname(self.model_file), "tokens.json")
        try:
            if os.path.isfile(vocab_path):
                with open(vocab_path, "r", encoding="utf-8") as handle:
                    tokens = json.load(handle)
                if isinstance(tokens, list):
                    self.tokens = [str(token) for token in tokens]
                    self._token_to_id = {token: index for index, token in enumerate(self.tokens)}
                    self._pieces_by_length = sorted(
                        (token for token in self.tokens if token),
                        key=len,
                        reverse=True,
                    )
        except Exception:
            self.tokens = []
            self._token_to_id = {}
            self._pieces_by_length = []
        return bool(self.tokens)

    def Load(self, model_file):
        return self.load(model_file)

    def encode_as_pieces(self, text):
        value = str(text or "")
        if not value or not self.tokens:
            return list(value)
        # SentencePiece marks word boundaries with U+2581, including the leading one.
        normalized = "\u2581" + value.replace(" ", "\u2581")
        pieces = []
        index = 0
        while index < len(normalized):
            match = None
            for piece in self._pieces_by_length:
                if normalized.startswith(piece, index):
                    match = piece
                    break
            if match is None:
                index += 1
                continue
            pieces.append(match)
            index += len(match)
        return pieces

    def EncodeAsPieces(self, text):
        return self.encode_as_pieces(text)

    def decode_pieces(self, pieces):
        text = "".join(str(piece) for piece in (pieces or ()))
        return text.replace("\u2581", " ").strip()

    def DecodePieces(self, pieces):
        return self.decode_pieces(pieces)

    def encode_as_ids(self, text):
        return [self._token_to_id.get(piece, 0) for piece in self.encode_as_pieces(text)]

    def EncodeAsIds(self, text):
        return self.encode_as_ids(text)

    def id_to_piece(self, index):
        try:
            return self.tokens[int(index)]
        except Exception:
            return ""

    def IdToPiece(self, index):
        return self.id_to_piece(index)

    def decode_ids(self, ids):
        return self.decode_pieces(self.id_to_piece(index) for index in (ids or ()))

    def DecodeIds(self, ids):
        return self.decode_ids(ids)

    def get_piece_size(self):
        return len(self.tokens)

    def GetPieceSize(self):
        return self.get_piece_size()


def install_sentencepiece_fallback():
    """Register a minimal ``sentencepiece`` module only if the real one is unavailable."""
    try:
        import sentencepiece  # noqa: F401
        return False
    except Exception:
        module = types.ModuleType("sentencepiece")
        module.SentencePieceProcessor = SentencePieceProcessor
        module.__version__ = "0.0.0-fallback"
        sys.modules["sentencepiece"] = module
        return True
