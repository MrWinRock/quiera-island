import { invoke } from "@tauri-apps/api/core";

export const metrics = ["cpu", "memory", "gpu", "network"] as const;
export type Metric = (typeof metrics)[number];
export type PanelTab = Metric | "drives" | "battery";

export interface NamedValue {
  name: string;
  value: number;
}

export interface DriveReading {
  name: string;
  used: number;
  total: number;
}

export interface BatteryReading {
  percent: number;
  charging: boolean;
  pluggedIn: boolean;
  remainingSecs: number | null;
}

export interface PerformanceSnapshot {
  cpu: number | null;
  memoryUsed: number | null;
  memoryTotal: number | null;
  gpu: number | null;
  adapter: string | null;
  received: number | null;
  sent: number | null;
  processes: { pid: number; name: string; value: number; icon?: string | null }[];
  cpuSystem?: number | null;
  cpuUser?: number | null;
  cpuIdle?: number | null;
  cpuCores?: number[];
  cpuCoreTypes?: number[];
  cpuGhz?: number | null;
  cpuMaxGhz?: number | null;
  cpuTemp?: number | null;
  cpuName?: string | null;
  processCount?: number | null;
  threadCount?: number | null;
  handleCount?: number | null;
  uptimeSecs?: number | null;
  memoryAvailable?: number | null;
  memoryCommitted?: number | null;
  memoryCommitLimit?: number | null;
  memoryCached?: number | null;
  memoryPaged?: number | null;
  memoryNonPaged?: number | null;
  gpuVramUsed?: number | null;
  gpuVramTotal?: number | null;
  gpuEngines?: NamedValue[];
  diskRead?: number | null;
  diskWrite?: number | null;
  diskActive?: number | null;
  drives?: DriveReading[];
  networkName?: string | null;
  networkLinkBps?: number | null;
  networkTotalReceived?: number | null;
  networkTotalSent?: number | null;
  battery?: BatteryReading | null;
}

export interface SampleRequest {
  session: string;
  metric: Metric;
  panel: boolean;
  background?: boolean;
}

export const performanceSnapshot = (request: SampleRequest) =>
  invoke<PerformanceSnapshot>("performance_snapshot", { ...request });
export const openTaskManager = () => invoke<void>("open_task_manager");
