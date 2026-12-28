"""Minimal Qwen2 causal LM matching CosyVoice's Qwen2LM state_dict layout."""
import json
import math
import os
import torch
import torch.nn as nn
import torch.nn.functional as F


class Qwen2Config:
    def __init__(self, path):
        d = json.load(open(os.path.join(path, "config.json"), encoding="utf-8"))
        self.hidden_size = d["hidden_size"]
        self.intermediate_size = d["intermediate_size"]
        self.num_hidden_layers = d["num_hidden_layers"]
        self.num_attention_heads = d["num_attention_heads"]
        self.num_key_value_heads = d["num_key_value_heads"]
        self.vocab_size = d["vocab_size"]
        self.rms_norm_eps = d.get("rms_norm_eps", 1e-6)
        self.rope_theta = d.get("rope_theta", 10000.0)
        self.max_position_embeddings = d.get("max_position_embeddings", 32768)
        self.head_dim = self.hidden_size // self.num_attention_heads


class RMSNorm(nn.Module):
    def __init__(self, dim, eps):
        super().__init__()
        self.weight = nn.Parameter(torch.ones(dim))
        self.eps = eps

    def forward(self, x):
        return x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + self.eps) * self.weight


def rotate_half(x):
    x1 = x[..., : x.shape[-1] // 2]
    x2 = x[..., x.shape[-1] // 2 :]
    return torch.cat((-x2, x1), dim=-1)


def apply_rotary(q, k, cos, sin):
    return q * cos + rotate_half(q) * sin, k * cos + rotate_half(k) * sin


class Qwen2Attention(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.cfg = cfg
        self.q_proj = nn.Linear(cfg.hidden_size, cfg.num_attention_heads * cfg.head_dim, bias=True)
        self.k_proj = nn.Linear(cfg.hidden_size, cfg.num_key_value_heads * cfg.head_dim, bias=True)
        self.v_proj = nn.Linear(cfg.hidden_size, cfg.num_key_value_heads * cfg.head_dim, bias=True)
        self.o_proj = nn.Linear(cfg.num_attention_heads * cfg.head_dim, cfg.hidden_size, bias=False)

    def forward(self, x, cos, sin, past_kv=None):
        B, L, _ = x.shape
        q = self.q_proj(x).view(B, L, self.cfg.num_attention_heads, self.cfg.head_dim).transpose(1, 2)
        k = self.k_proj(x).view(B, L, self.cfg.num_key_value_heads, self.cfg.head_dim).transpose(1, 2)
        v = self.v_proj(x).view(B, L, self.cfg.num_key_value_heads, self.cfg.head_dim).transpose(1, 2)
        q, k = apply_rotary(q, k, cos, sin)
        if past_kv is not None:
            pk, pv = past_kv
            k = torch.cat([pk, k], dim=2)
            v = torch.cat([pv, v], dim=2)
        new_kv = (k, v)
        rep = self.cfg.num_attention_heads // self.cfg.num_key_value_heads
        if rep > 1:
            k = k.repeat_interleave(rep, dim=1)
            v = v.repeat_interleave(rep, dim=1)
        scores = torch.matmul(q, k.transpose(2, 3)) / math.sqrt(self.cfg.head_dim)
        total = k.shape[2]
        if L > 1:
            past_len = total - L
            qpos = torch.arange(past_len, total, device=x.device)
            kpos = torch.arange(total, device=x.device)
            mask = kpos[None, :] <= qpos[:, None]
            scores = scores.masked_fill(~mask[None, None, :, :], torch.finfo(scores.dtype).min)
        attn = F.softmax(scores.float(), dim=-1).to(scores.dtype)
        out = torch.matmul(attn, v).transpose(1, 2).reshape(B, L, self.cfg.hidden_size)
        return self.o_proj(out), new_kv


class Qwen2MLP(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.gate_proj = nn.Linear(cfg.hidden_size, cfg.intermediate_size, bias=False)
        self.up_proj = nn.Linear(cfg.hidden_size, cfg.intermediate_size, bias=False)
        self.down_proj = nn.Linear(cfg.intermediate_size, cfg.hidden_size, bias=False)

    def forward(self, x):
        return self.down_proj(F.silu(self.gate_proj(x)) * self.up_proj(x))


class Qwen2DecoderLayer(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.self_attn = Qwen2Attention(cfg)
        self.mlp = Qwen2MLP(cfg)
        self.input_layernorm = RMSNorm(cfg.hidden_size, cfg.rms_norm_eps)
        self.post_attention_layernorm = RMSNorm(cfg.hidden_size, cfg.rms_norm_eps)

    def forward(self, x, cos, sin, past_kv=None):
        h, kv = self.self_attn(self.input_layernorm(x), cos, sin, past_kv)
        x = x + h
        x = x + self.mlp(self.post_attention_layernorm(x))
        return x, kv


class Qwen2Model(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.cfg = cfg
        self.embed_tokens = nn.Embedding(cfg.vocab_size, cfg.hidden_size)
        self.layers = nn.ModuleList([Qwen2DecoderLayer(cfg) for _ in range(cfg.num_hidden_layers)])
        self.norm = RMSNorm(cfg.hidden_size, cfg.rms_norm_eps)
        inv_freq = 1.0 / (cfg.rope_theta ** (torch.arange(0, cfg.head_dim, 2, dtype=torch.float32) / cfg.head_dim))
        self.register_buffer("_inv_freq", inv_freq, persistent=False)

    def forward(self, inputs_embeds, attention_mask=None, past_key_values=None, use_cache=False, **kw):
        B, L, _ = inputs_embeds.shape
        past = past_key_values or [None] * len(self.layers)
        past_len = 0 if past[0] is None else past[0][0].shape[2]
        pos = torch.arange(past_len, past_len + L, device=inputs_embeds.device, dtype=torch.float32)
        freqs = torch.outer(pos, self._inv_freq.to(inputs_embeds.device))
        emb = torch.cat([freqs, freqs], dim=-1)
        cos = emb.cos().to(inputs_embeds.dtype).unsqueeze(0).unsqueeze(1)
        sin = emb.sin().to(inputs_embeds.dtype).unsqueeze(0).unsqueeze(1)
        x = inputs_embeds
        new_cache = []
        for layer, pkv in zip(self.layers, past):
            x, kv = layer(x, cos, sin, pkv)
            new_cache.append(kv)
        x = self.norm(x)
        return x, tuple(new_cache)


class Qwen2ForCausalLM(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.config = cfg
        self.model = Qwen2Model(cfg)
        self.lm_head = nn.Linear(cfg.hidden_size, cfg.vocab_size, bias=False)

    @classmethod
    def from_pretrained(cls, path, *a, **kw):
        return cls(Qwen2Config(path))

    def forward(self, inputs_embeds=None, input_ids=None, attention_mask=None, output_hidden_states=False,
                return_dict=False, use_cache=False, past_key_values=None, **kw):
        x = inputs_embeds if inputs_embeds is not None else self.model.embed_tokens(input_ids)
        h, cache = self.model(x, attention_mask=attention_mask, past_key_values=past_key_values, use_cache=use_cache)

        class _Out:
            pass
        out = _Out()
        out.logits = self.lm_head(h)
        out.hidden_states = (h,)
        out.past_key_values = cache
        return out
