# -*- coding: utf-8 -*-
"""
DANN 跨域故障诊断模型（重新实现版）

这是基于标准 DANN（Ganin & Lempitsky, 2016）自主实现的**特征级**版本，
针对小样本、多通道（加速度+角速度）场景做了适配：

  与 GitHub 原仓库（domain-adaptation-signal）的差异：
    原仓库  : 1D CNN，in_channels=1，6400 维特征 ≈ 129 万参数（面向大样本轴承数据）
    本实现  : 特征级 MLP，输入 32 维手工特征 → 64 维隐层 ≈ 4 千参数（面向小样本）
    算法原理: 两者相同（GRL 梯度反转 + 域判别器 + 对抗损失）

结构：
  输入特征 x(32) → h = ReLU(fc1) [64]
                    ├─ cls → 类别 logits (n_cls)
                    └─ dom → GRL → 域 logits (n_dom)

用法见 demo.py；核心导出：GRL, SmallDANN, train_dann, predict
"""
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

__all__ = ["GRL", "SmallDANN", "train_dann", "predict"]


class GRL(torch.autograd.Function):
    """梯度反转层：前向恒等，反向乘 -lambda。"""

    @staticmethod
    def forward(ctx, x, lam):
        ctx.lam = lam
        return x.view_as(x)

    @staticmethod
    def backward(ctx, grad_output):
        return -ctx.lam * grad_output, None


class SmallDANN(nn.Module):
    """特征级 DANN：共享隐层 + 分类头 + 域判别头。

    参数：
        d_in  输入特征维度（默认 32，与手工特征一致）
        h     隐层维度（默认 64）
        n_cls 类别数（默认 4）
        n_dom 域数（默认 2，二分类域判别）
    """

    def __init__(self, d_in=32, h=64, n_cls=4, n_dom=2):
        super().__init__()
        self.fc1 = nn.Linear(d_in, h)
        self.cls = nn.Linear(h, n_cls)
        self.dom = nn.Linear(h, n_dom)

    def forward(self, x, lam=1.0):
        h = F.relu(self.fc1(x))
        return self.cls(h), self.dom(GRL.apply(h, lam)), h


def _lam_schedule(step, total):
    """DANN 的 lambda 调度：0 → 1 平滑上升。"""
    p = step / max(total, 1)
    return 2.0 / (1.0 + np.exp(-5.0 * p)) - 1.0


def train_dann(Xs, ys, Xt, Xte, yte, alpha=1.0, epochs=400, lr=1e-2, seed=0):
    """训练 DANN 并评估目标域。

    参数：
        Xs, ys    源域特征与标签（有标签，参与分类+域判别）
        Xt        目标域特征（无标签，仅参与域对齐）
        Xte, yte  目标域测试特征与标签（仅评估，不参与训练）
        alpha     域损失权重（>0 才启用对抗）
    返回 dict：
        model     训练好的 SmallDANN
        pred      目标域预测标签
        acc       目标域准确率
        hist      每轮目标域准确率曲线
        h         源+目标的隐层表示（用于 t-SNE）
    """
    torch.manual_seed(seed)
    np.random.seed(seed)
    net = SmallDANN(d_in=Xs.shape[1], h=64,
                    n_cls=int(ys.max()) + 1, n_dom=2)
    opt = torch.optim.Adam(net.parameters(), lr=lr)

    xs = torch.tensor(Xs, dtype=torch.float32)
    yst = torch.tensor(ys, dtype=torch.long)
    xt = torch.tensor(Xt, dtype=torch.float32)
    n = len(xs)
    hist = []

    for ep in range(epochs):
        net.train()
        lam = _lam_schedule(ep, epochs)
        perm = torch.randperm(n)
        opt.zero_grad()
        cls_s, dom_s, _ = net(xs[perm], lam)
        _, dom_t, _ = net(xt, lam)
        loss = F.cross_entropy(cls_s, yst[perm])
        if alpha > 0:
            loss = loss + alpha * 0.5 * (
                F.cross_entropy(dom_s, torch.zeros(n, dtype=torch.long))
                + F.cross_entropy(dom_t, torch.ones(len(xt), dtype=torch.long)))
        loss.backward()
        opt.step()
        net.eval()
        with torch.no_grad():
            acc = float((net(torch.tensor(Xte, dtype=torch.float32))[0].argmax(1).numpy() == yte).mean())
        hist.append(acc)

    net.eval()
    with torch.no_grad():
        pred = net(torch.tensor(Xte, dtype=torch.float32))[0].argmax(1).numpy()
        _, _, h_s = net(xs)
        _, _, h_t = net(xt)
    return dict(
        model=net,
        pred=pred,
        acc=float((pred == yte).mean()),
        hist=hist,
        h=np.vstack([h_s.numpy(), h_t.numpy()]),
        is_tgt=np.r_[np.zeros(len(h_s), bool), np.ones(len(h_t), bool)],
        y_all=np.r_[ys, yte],
        n_cls=int(ys.max()) + 1,       # 部署重载时需要
        d_in=Xs.shape[1],
    )


def predict(model, X):
    """用训练好的模型对特征 X 做类别预测。"""
    model.eval()
    with torch.no_grad():
        x = torch.tensor(X, dtype=torch.float32)
        return model(x)[0].argmax(1).numpy()


def predict_proba(model, X):
    """预测并返回各类概率（部署用，前端显示置信度）。"""
    model.eval()
    with torch.no_grad():
        x = torch.tensor(X, dtype=torch.float32)
        return torch.softmax(model(x)[0], dim=1).numpy()


def save_model(model, path):
    """保存模型权重到 .pth 文件（部署用）。"""
    torch.save(model.state_dict(), path)
    return path


def load_model(path, d_in=32, h=64, n_cls=4, n_dom=2):
    """从 .pth 加载 SmallDANN。

    注意：d_in / h / n_cls / n_dom 必须与训练时一致；
    保存时最好同时记录这些结构参数（见 save 返回说明）。
    """
    net = SmallDANN(d_in=d_in, h=h, n_cls=n_cls, n_dom=n_dom)
    net.load_state_dict(torch.load(path, map_location="cpu"))
    net.eval()
    return net
