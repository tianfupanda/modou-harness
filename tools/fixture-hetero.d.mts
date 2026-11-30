// tools/fixture-hetero.mjs 的类型声明
export interface ModuleFixture { buggy: string; fixed: string; test: string }
export const MODULES: Record<string, ModuleFixture>;
export const ALL: string[];
export const OVERLAP_MODULES: Record<string, { test: string }>;
export function cards(names?: string[]): Array<{
  id: string; goal: string; acceptance: Array<{ cmd: string; expect_exit: number }>;
  writeScope: string[]; dependsOn: string[];
}>;
export function overlapCards(): Array<{
  id: string; goal: string; acceptance: Array<{ cmd: string; expect_exit: number }>;
  writeScope: string[]; dependsOn: string[];
}>;
export function contextOverlap(a: { writeScope: string[] }, b: { writeScope: string[] }): boolean;
