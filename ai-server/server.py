# -*- coding: utf-8 -*-
"""
server.py — AI 智能诊断 WebSocket 服务端（新版 SmallDANN 模型）

加载交接包中的 SmallDANN（3 类：正常 / 质量块 / 轴承故障），
从 fault_dataset 读取 win_*.npy（6, 1024）窗口回放推理，
每 2 秒广播一条诊断结果给所有前端客户端。

演示模式：读本地 .npy 回放（未接实时 IMU），与旧版行为一致。
"""
import asyncio
import json
import os
import random
import time

import numpy as np
import torch
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from dann import load_model
from features import features

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")

# 加载模型结构 + 标准化参数 + 类别表
INFO = json.load(open(os.path.join(BASE_DIR, "deploy", "model_info.json"), encoding="utf-8"))
MEAN = np.array(INFO["scaler_mean"], dtype=np.float32)
SCALE = np.array(INFO["scaler_scale"], dtype=np.float32)
CLASS_NAMES = INFO["class_names"]  # ["正常", "质量块", "轴承故障"]

MODEL = load_model(
    os.path.join(BASE_DIR, "deploy", "dann_model.pth"),
    d_in=INFO["d_in"], h=INFO["h"], n_cls=INFO["n_cls"], n_dom=INFO["n_dom"],
).to(DEVICE)
MODEL.eval()

connected_clients = []


def collect_win_files():
    """扫描 fault_dataset，返回上线 3 类（正常/质量块/轴承故障）的窗口文件列表。"""
    candidates = [
        os.path.join(BASE_DIR, "data", "fault_dataset"),
        os.path.join(BASE_DIR, "DANN模型交接包", "dann_model_handover", "data", "fault_dataset"),
    ]
    files = []
    for data_dir in candidates:
        if not os.path.isdir(data_dir):
            continue
        for root, _, filenames in os.walk(data_dir):
            for f in filenames:
                if f.endswith(".npy") and any(f.startswith("win_" + c + "_") for c in CLASS_NAMES):
                    files.append(os.path.join(root, f))
    return files


def run_inference(win: np.ndarray):
    """对 (6, n) 六轴窗口执行推理，返回 (类别编号, 置信度)。"""
    f = features(win)
    x = (f - MEAN) / SCALE
    x = torch.from_numpy(x).float().unsqueeze(0).to(DEVICE)
    with torch.no_grad():
        logits = MODEL(x)[0]
        probs = torch.softmax(logits, dim=1)
        pred = int(torch.argmax(probs, dim=1).item())
        conf = float(probs[0, pred].item())
    return pred, conf


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    connected_clients.append(ws)
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        connected_clients.remove(ws)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "device": str(DEVICE),
        "model": "SmallDANN",
        "classes": CLASS_NAMES,
    }


async def auto_diagnose():
    win_files = collect_win_files()
    if not win_files:
        print("[WARN] 未找到 win_*.npy 窗口文件")
        return
    print(f"[INFO] 找到 {len(win_files)} 个窗口文件，开始自动诊断")

    while True:
        await asyncio.sleep(2)
        if not connected_clients:
            continue
        try:
            file_path = random.choice(win_files)
            win = np.load(file_path)
            pred_class, confidence = run_inference(win)
            status = "正常" if pred_class == 0 else "异常"
            result = {
                "time": time.strftime("%Y-%m-%d %H:%M:%S"),
                "sensor_data": os.path.basename(file_path),
                "class": pred_class,
                "confidence": round(confidence, 4),
                "status": status,
                "class_name": CLASS_NAMES[pred_class],
            }
            for ws in connected_clients:
                try:
                    await ws.send_text(json.dumps(result, ensure_ascii=False))
                except Exception:
                    pass
        except Exception:
            pass


@app.on_event("startup")
async def startup():
    asyncio.create_task(auto_diagnose())


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8000)