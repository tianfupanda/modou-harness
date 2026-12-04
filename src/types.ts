// 跨模块共享的最小类型。刻意不做 "provider 抽象矩阵"（02 §17 反模式）。
export type Role = 'user' | 'assistant';

export interface Message {
  role: Role;
  content: string | Array<Record<string, unknown>>;
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type ExitCode = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface TaskItem {
  id: string;
  subject: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}