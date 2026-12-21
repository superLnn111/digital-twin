# -*- coding: utf-8 -*-
"""
实时特征提取模块（供 ai-server 部署用，无本地路径依赖）。

把一段六轴 IMU 窗口转成 32 维特征，直接喂给 SmallDANN。

用法：
    from features import features
    f = features(win)          # win: (6, n) float32/float64，单位见下
    pred = predict(model, f[None, :])

窗口要求：
    形状 (6, n)：前 3 行 = 加速度 ax/ay/az (m/s²)，后 3 行 = 角速度 gx/gy/gz (°/s)
    n 建议 1024 @ 200 Hz（约 5.12 s）；n 可变，但频率特征按 FS=200 解释

依赖：仅 numpy
"""
import numpy as np

FS = 200.0          # 采样率（Hz），若平台实际采样率不同请改这里
WINDOW = 1024       # 建议窗口长度

# 32 维特征名（与输出顺序一一对应）
FEATURE_NAMES = [
    # 三轴加速度时域（12 维）
    "ax_std", "ax_kurt", "ax_crest", "ax_zcr",
    "ay_std", "ay_kurt", "ay_crest", "ay_zcr",
    "az_std", "az_kurt", "az_crest", "az_zcr",
    # 频带能量比（5 维，各频段能量占总能量比例，Hz）
    "e_0.5-3", "e_3-8", "e_8-15", "e_15-25", "e_25-50",
    # 谱特征（4 维）
    "peak_hz",      # 主峰频率（0.5–50 Hz 内最大谱线的频率）
    "peak_ratio",   # 主峰能量占比
    "entropy",      # 谱熵（能量分散程度）
    "centroid",     # 谱质心（能量重心频率）
    # 轴间相关（3 维）
    "corr_xy", "corr_xz", "corr_yz",
    # 角速度（8 维）——区分自由旋转 / 人为激励 / 不平衡的关键
    "gyro_med",     # |ω| 中位 (°/s)，最强判别特征
    "gyro_p90",     # |ω| 90 分位
    "gyro_p99",     # |ω| 99 分位
    "gyro_max",     # |ω| 最大
    "excite_frac",  # |ω|>30 °/s 的时间占比（人为激励占比）
    "gx_std", "gy_std", "gz_std",
]


def features(w):
    """
    w: (C, n)，C=3（仅加速度）或 6（加速度+角速度），自动兼容。
    返回 32 维 float32 特征向量。
    """
    w = w.astype(np.float64)
    C, n = w.shape
    f = []

    # ---- 加速度时域（每轴 4 个：std / 峭度 / 峰值因子 / 过零率）----
    for k in range(3):
        v = w[k]
        sd = v.std() + 1e-9
        f += [v.std(),
              np.mean((v - v.mean()) ** 4) / sd ** 4,
              float(np.abs(v).max() / sd),
              float(np.mean(np.abs(np.diff(np.sign(v)))) / 2)]

    # ---- 频域（对三轴加速度整体）----
    win = np.hanning(n)[:, None]
    sp = np.abs(np.fft.rfft(w[:3].T * win, axis=0)) / (n / 2)
    fr = np.fft.rfftfreq(n, 1 / FS)
    mag = np.linalg.norm(sp, axis=1)
    tot = mag.sum() + 1e-12
    for lo, hi in [(0.5, 3), (3, 8), (8, 15), (15, 25), (25, 50)]:
        m = (fr >= lo) & (fr < hi)
        f.append(float(mag[m].sum() / tot))
    m = (fr >= 0.5) & (fr <= 50)
    k = int(np.argmax(mag[m]))
    f.append(float(fr[m][k]))                        # 主峰
    f.append(float(mag[m][k] / tot))                 # 主峰占比
    p = mag[m] / tot
    f.append(float(-(p * np.log(p + 1e-12)).sum()))  # 谱熵
    f.append(float((fr[m] * mag[m]).sum() / (mag[m].sum() + 1e-12)))  # 谱质心

    # ---- 轴间相关 ----
    c = np.corrcoef(w[:3])
    f += [float(c[0, 1]), float(c[0, 2]), float(c[1, 2])]

    # ---- 角速度 ----
    if C >= 6:
        g = w[3:6]
        gn = np.linalg.norm(g, axis=0)
        f += [float(np.median(gn)),
              float(np.percentile(gn, 90)),
              float(np.percentile(gn, 99)),
              float(gn.max()),
              float(np.mean(gn > 30.0)),
              float(g[0].std()), float(g[1].std()), float(g[2].std())]

    return np.array(f, np.float32)


def preprocess_raw(acc, gyro):
    """
    平台实时数据预处理：去重力 / 去零偏。
    acc: (3, n) m/s² 原始加速度；gyro: (3, n) °/s 原始角速度。
    返回 (6, n)，可直接喂 features()。
    """
    a = np.asarray(acc, np.float64)
    g = np.asarray(gyro, np.float64)
    a = a - a.mean(axis=1, keepdims=True)
    g = g - g.mean(axis=1, keepdims=True)
    return np.vstack([a, g]).astype(np.float32)
