type Io = { stdout: { write(chunk: string): unknown }; stderr: { write(chunk: string): unknown } };
export const BROWSER_BOUND: readonly string[];
export function sourceInventory(root: string): string[];
export function verifyCoverage(report: unknown, files: readonly string[]): void;
export function checkWorkspace(root: string): void;
export function main(root: string, io: Io): number;
