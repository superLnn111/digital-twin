// ========== 1. 导入依赖 ==========

// createContext：创建全局共享数据容器（React Context）
// useContext：子组件读取 Context 数据用的 Hook
// useEffect：组件挂载后执行副作用（连接WebSocket、请求数据）
// useState：在组件内创建响应式状态（值变了会自动重渲染）
// useRef：创建一个跨渲染周期不变的可变引用（存WebSocket对象）
// useCallback：缓存函数，防止每次渲染都重新创建（connect函数不变，useEffect不会重复触发）
// ReactNode：TypeScript类型，表示可以放入JSX的任何内容（字符串、数字、JSX元素等）
import { createContext, useContext, useEffect, useState, useRef, useCallback, type ReactNode } from "react";

// ========== 2. 数据类型定义 ==========

// DiagnosisResult：AI后端发来的每条诊断结果的形状
export interface DiagnosisResult {
  time: string; // 诊断时间，如 "2026-12-21 13:21:47"
  sensor_data: string; // 数据文件名，如 "win_轴承故障_10_425.npy"
  class: number; // 故障类别编号：0=正常, 1=质量块, 2=轴承故障
  confidence: number; // 置信度 0~1，越接近1模型越确定
  status: string; // 状态文字，如 "异常" 或 "正常"
  class_name?: string; // 类别中文名（可选），如 "轴承故障"
  error?: string; // 错误信息（可选），有错误时说明诊断失败
  seq?: number; // 后端递增序号，用于轮询去重
}

// DiagnosisContextType：Context 对外暴露的数据结构
interface DiagnosisContextType {
  results: DiagnosisResult[]; // 历史诊断记录（最多50条）
  chartData: { time: string; confidence: number; class: number }[]; // 图表用的简化数据（最多60条）
  connected: boolean; // WebSocket连接状态
  latestResult: DiagnosisResult | null; // 最新一条诊断结果
}

// ========== 3. 诊断数据地址 ==========
// 后端每 2 秒把最新诊断结果写入静态 JSON，前端轮询此文件获取数据
const LATEST_URL = "/ai/latest.json";

// ========== 4. 创建 Context 容器 ==========
// createContext 创建一个"全局数据洞"，给默认值（Provider注入值前用这些默认值）
const DiagnosisContext = createContext<DiagnosisContextType>({
  results: [],
  chartData: [],
  connected: false,
  latestResult: null,
});

// ========== 5. DiagnosisProvider：数据提供者 ==========
// 这是Context的"数据源"，包裹在Layout组件中，所有子页面都能读取诊断数据
// { children }: 接收被包裹的子组件（React会把Layout里<Outlet />的子页面作为children传进来）
export function DiagnosisProvider({ children }: { children: ReactNode }) {
  // --- 状态声明 ---
  // 全部用 useState 创建响应式状态：值变了React自动重渲染

  // results：存放所有接收到的诊断记录，初始化空数组
  const [results, setResults] = useState<DiagnosisResult[]>([]);
  // chartData：图表用数据，比results精简（只要时间+置信度+类别），初始化空数组
  const [chartData, setChartData] = useState<{ time: string; confidence: number; class: number }[]>([]);
  // connected：当前与AI后端的连接状态，刚开始是false（断开的）
  const [connected, setConnected] = useState(false);
  // latestResult：最新一条诊断，方便MainMonitor快速获取当前状态
  const [latestResult, setLatestResult] = useState<DiagnosisResult | null>(null);

  // seqRef：记录已处理的最新 seq，避免轮询时重复处理同一结果
  const seqRef = useRef<number | null>(null);

  // processResult：把一条新诊断结果写入状态（按 seq 去重）
  const processResult = useCallback((data: DiagnosisResult) => {
    if (data.seq != null) {
      if (seqRef.current === data.seq) return;
      seqRef.current = data.seq;
    }
    setLatestResult(data);
    setResults((prev) => [...prev.slice(-50), data]);
    setChartData((prev) => {
      const point = {
        time: data.time?.slice(11, 19) || "",
        confidence: data.confidence || 0,
        class: data.class ?? -1,
      };
      return [...prev.slice(-60), point];
    });
  }, []);

  // poll：拉取一次 latest.json
  const poll = useCallback(async () => {
    try {
      const res = await fetch(LATEST_URL, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: DiagnosisResult = await res.json();
      setConnected(true);
      processResult(data);
    } catch (e) {
      setConnected(false);
    }
  }, [processResult]);

  // --- useEffect：组件挂载后立即拉取一次，并每 2 秒轮询 ---
  useEffect(() => {
    poll();
    const timer = setInterval(poll, 2000);
    return () => clearInterval(timer);
  }, [poll]);

  // --- 渲染：把数据和状态注入 Context ---
  // Provider 的 value 属性 = 所有要共享的数据
  // {children} = 所有被 <DiagnosisProvider> 包裹的子组件（即所有页面）
  // 子组件里调用 useDiagnosis() 就能拿到这个 value 里的全部数据
  return (
    <DiagnosisContext.Provider value={{ results, chartData, connected, latestResult }}>
      {children}
    </DiagnosisContext.Provider>
  );
}

// ========== 6. useDiagnosis：消费数据的快捷 Hook ==========
// 子组件（MainMonitor、AIDiagnosis等）导入并调用 useDiagnosis()，
// 就能直接拿到 { results, chartData, connected, latestResult }
export function useDiagnosis() {
  return useContext(DiagnosisContext);
}