# -*- coding: utf-8 -*-
"""
服务器侧推理示例（自包含，所有路径相对本文件，可拷到任意机器使用）

流程：实时六轴原始信号 → preprocess_raw → features → 标准化 → SmallDANN → 类别+置信度

依赖：numpy、torch（见 README）
"""
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from features import features, preprocess_raw   # noqa: E402
from dann import load_model, predict, predict_proba  # noqa: E402

# ---------- 初始化（服务器启动时执行一次） ----------
INFO = json.load(open(os.path.join(HERE, "deploy", "model_info.json"), encoding="utf-8"))
MEAN = np.array(INFO["scaler_mean"], dtype=np.float32)
SCALE = np.array(INFO["scaler_scale"], dtype=np.float32)
CLASS_NAMES = INFO["class_names"]

MODEL = load_model(
    os.path.join(HERE, "deploy", "dann_model.pth"),
    d_in=INFO["d_in"], h=INFO["h"], n_cls=INFO["n_cls"], n_dom=INFO["n_dom"])


def diagnose(acc, gyro):
    """
    实时诊断入口。
    acc : (3, n) 三轴加速度原始值 (m/s²)
    gyro: (3, n) 三轴角速度原始值 (°/s)
    返回 (类别名, 置信度 0-1)
    """
    w = preprocess_raw(acc, gyro)          # 去重力/零偏 → (6, n)
    f = features(w)                        # 32 维
    x = (f - MEAN) / SCALE                 # 与训练一致的标准化（必须！）
    proba = predict_proba(MODEL, x[None, :])[0]
    k = int(np.argmax(proba))
    return CLASS_NAMES[k], float(proba[k])


def diagnose_feature(f32):
    """已提取 32 维特征的输入版本（可选）。"""
    x = (np.asarray(f32, np.float32) - MEAN) / SCALE
    proba = predict_proba(MODEL, x[None, :])[0]
    k = int(np.argmax(proba))
    return CLASS_NAMES[k], float(proba[k])


# ---------- 自检（直接运行本文件时执行） ----------
if __name__ == "__main__":
    print("类别表:", CLASS_NAMES)
    print("自检：用随机信号跑一遍推理……")
    rng = np.random.default_rng(0)
    acc = rng.normal(0, 1, (3, 1024)).astype(np.float32)      # 模拟加速度
    gyro = rng.normal(0, 1, (3, 1024)).astype(np.float32)     # 模拟角速度
    name, conf = diagnose(acc, gyro)
    print(f"  输出：{name}（置信度 {conf*100:.1f}%）")
    # 用真实数据自检（若包内带了数据）
    data_dir = os.path.join(HERE, "data", "fault_dataset")
    if os.path.isdir(data_dir):
        import pandas as pd
        lab = pd.read_csv(os.path.join(data_dir, "labels.csv"))
        lab3 = lab[lab.state.isin(CLASS_NAMES)]          # 只取上线的 3 类
        row = lab3.iloc[0]
        w = np.load(os.path.join(data_dir, f"win_{row.fid}.npy"))   # (6, 1024) 已去均值
        f = features(w)
        name, conf = diagnose_feature(f)
        print(f"  真实样本自检（标注={row.state}）：预测 {name}（置信度 {conf*100:.1f}%）")
        ok = "✓ 一致" if name == row.state else "✗ 不一致（可接受：该模型留一文件 CV 54.5%）"
        print(f"  {ok}")
    print("\n初始化与推理链路 OK")
